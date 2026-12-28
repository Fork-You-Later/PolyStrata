"""serve/memory_breakdown.py - Best-effort per-component VRAM, RAM, disk, and profile diagnostics for GET /metrics.

Everything here is read-only and never raises: missing configs, absent files, mock engines,
or missing psutil simply leave the corresponding fields None or omitted.
"""
from __future__ import annotations

import collections
import csv
import io
import os
import re
import struct
import subprocess
import sys
import threading
import time
from pathlib import Path

MIB = 1024 * 1024
DISK_CACHE_TTL_S = 30.0
PROC_VRAM_TTL_S = 5.0
ITL_RING_MAX = 4096


class ItlRing:
    """Bounded thread-safe ring of true per-token inter-token latency deltas (milliseconds)."""

    def __init__(self, maxlen: int = ITL_RING_MAX):
        self._lock = threading.Lock()
        self._samples: collections.deque[float] = collections.deque(maxlen=maxlen)

    def observe_ms(self, dt_ms: float) -> None:
        if not (0.0 < dt_ms < 60000.0):
            return
        with self._lock:
            self._samples.append(dt_ms)

    def reset(self) -> None:
        with self._lock:
            self._samples.clear()

    def snapshot(self) -> dict:
        with self._lock:
            vals = list(self._samples)
        n = len(vals)
        if not n:
            return {"count": 0, "min_ms": None, "p50_ms": None, "p95_ms": None,
                    "p99_ms": None, "max_ms": None, "mean_ms": None, "recent_ms": []}
        s = sorted(vals)

        def _pct(q: float) -> float:
            idx = min(n - 1, max(0, int(round(q * (n - 1)))))
            return round(s[idx], 2)

        return {
            "count": n,
            "min_ms": round(s[0], 2),
            "p50_ms": _pct(0.50),
            "p95_ms": _pct(0.95),
            "p99_ms": _pct(0.99),
            "max_ms": round(s[-1], 2),
            "mean_ms": round(sum(s) / n, 2),
            "recent_ms": [round(x, 2) for x in vals[-60:]],
        }


LIVE_ITL = ItlRing()


def format_requests_csv(requests_list: list[dict]) -> str:
    """Format request history records as CSV for GET /api/export?format=csv."""
    cols = [
        "id", "time", "finish", "prompt_tokens", "reused", "output_tokens",
        "prompt_ms", "decode_ms", "decode_tok_s", "hit_rate", "pcie_share",
        "duration_s", "drafts_offered", "drafts_accepted", "first_engine_token_s",
    ]
    buf = io.StringIO()
    writer = csv.DictWriter(buf, fieldnames=cols, extrasaction="ignore")
    writer.writeheader()
    for r in requests_list:
        if isinstance(r, dict):
            writer.writerow({k: r.get(k, "") for k in cols})
    return buf.getvalue()

_disk_cache_lock = threading.Lock()
_disk_cache: dict[tuple[str, float | None], tuple[float, dict]] = {}
_log_cache_lock = threading.Lock()
_log_cache: dict[tuple[str, int], tuple[float, dict]] = {}
_conv_dir_cache_lock = threading.Lock()
_conv_dir_cache: dict[str, tuple[float, dict]] = {}
_proc_vram_lock = threading.Lock()
_proc_vram_cache: dict[int, tuple[float, int | None]] = {}
_proc_vram_refreshing: set[int] = set()
_ram_lists_lock = threading.Lock()
_ram_lists_cache: tuple[float, dict] | None = None
_ram_lists_refreshing = False
_proc_io_lock = threading.Lock()
_proc_io_prev: dict[int, tuple[float, int, int, int, int]] = {}
_session_io = {
    "last_pid": None,
    "startup_read_bytes": None,
    "startup_write_bytes": None,
    "peak_read_bps": 0,
    "peak_write_bps": 0,
}
RAM_LISTS_TTL_S = 5.0


def reset_io_session() -> None:
    """Clear accumulated session I/O counters (primarily for unit tests)."""
    with _proc_io_lock:
        _proc_io_prev.clear()
        _session_io.update({
            "last_pid": None,
            "startup_read_bytes": None,
            "startup_write_bytes": None,
            "peak_read_bps": 0,
            "peak_write_bps": 0,
        })


def _fetch_system_ram_standby() -> dict:
    try:
        if sys.platform == "win32":
            cmd = [
                "powershell", "-NoProfile", "-NonInteractive", "-Command",
                "$s = (Get-Counter "
                "'\\Memory\\Free & Zero Page List Bytes',"
                "'\\Memory\\Standby Cache Core Bytes',"
                "'\\Memory\\Standby Cache Normal Priority Bytes',"
                "'\\Memory\\Standby Cache Reserve Bytes',"
                "'\\Memory\\Modified Page List Bytes' "
                "-ErrorAction SilentlyContinue).CounterSamples; "
                "if ($s) { $s | ForEach-Object { $_.Path.Split('\\')[-1] + '=' + [int64]$_.CookedValue } }",
            ]
            out = subprocess.check_output(cmd, timeout=2.5, stderr=subprocess.DEVNULL, text=True)
            vals: dict[str, int] = {}
            for line in out.splitlines():
                if "=" in line:
                    k, v = line.split("=", 1)
                    k = k.strip().lower()
                    if v.strip().isdigit():
                        vals[k] = int(v.strip())
            if vals:
                standby = (
                    vals.get("standby cache core bytes", 0)
                    + vals.get("standby cache normal priority bytes", 0)
                    + vals.get("standby cache reserve bytes", 0)
                )
                return {
                    "standby_bytes": standby,
                    "free_zero_bytes": vals.get("free & zero page list bytes"),
                    "modified_bytes": vals.get("modified page list bytes"),
                }
        elif sys.platform.startswith("linux"):
            meminfo: dict[str, int] = {}
            with open("/proc/meminfo", "r", encoding="utf-8") as f:
                for line in f:
                    parts = line.split()
                    if len(parts) >= 2 and parts[1].isdigit():
                        meminfo[parts[0].rstrip(":")] = int(parts[1]) * 1024
            if "MemFree" in meminfo:
                standby = (
                    meminfo.get("Cached", 0)
                    + meminfo.get("Buffers", 0)
                    + meminfo.get("SReclaimable", 0)
                )
                return {
                    "standby_bytes": standby,
                    "free_zero_bytes": meminfo.get("MemFree"),
                    "modified_bytes": meminfo.get("Dirty"),
                }
    except Exception:
        return {}
    return {}


def system_ram_standby_bytes(*, now: float | None = None, blocking: bool = False) -> dict:
    """Return OS standby file-cache, free-zero, and modified RAM bytes (cached 5s, non-blocking on refresh)."""
    global _ram_lists_cache, _ram_lists_refreshing
    ts = time.monotonic() if now is None else now
    with _ram_lists_lock:
        if _ram_lists_cache is not None and (ts - _ram_lists_cache[0]) < RAM_LISTS_TTL_S:
            return _ram_lists_cache[1]
        cached_val = _ram_lists_cache[1] if _ram_lists_cache is not None else {}
        if not blocking and sys.platform == "win32":
            if not _ram_lists_refreshing:
                _ram_lists_refreshing = True

                def _bg() -> None:
                    global _ram_lists_cache, _ram_lists_refreshing
                    res = _fetch_system_ram_standby()
                    with _ram_lists_lock:
                        if res or _ram_lists_cache is None:
                            _ram_lists_cache = (time.monotonic(), res)
                        else:
                            _ram_lists_cache = (time.monotonic(), _ram_lists_cache[1])
                        _ram_lists_refreshing = False

                threading.Thread(target=_bg, name="strata-ram-standby", daemon=True).start()
            return cached_val

    res = _fetch_system_ram_standby()
    with _ram_lists_lock:
        _ram_lists_cache = (ts, res)
    return res


def engine_io_snapshot(proc, *, now: float | None = None) -> dict:
    """Return current engine-session disk I/O totals, rates, peak, IOPS, and avg read size (resets on restart)."""
    pid = getattr(proc, "pid", None)
    if not isinstance(pid, int) or pid <= 0:
        return {}
    ts = time.monotonic() if now is None else now
    try:
        import psutil  # type: ignore
        c = psutil.Process(pid).io_counters()
        rb = int(getattr(c, "read_bytes", 0))
        wb = int(getattr(c, "write_bytes", 0))
        rc = int(getattr(c, "read_count", 0))
        wc = int(getattr(c, "write_count", 0))
    except Exception:
        return {}

    read_bps = None
    write_bps = None
    read_iops = None
    write_iops = None
    avg_read_kb = None
    with _proc_io_lock:
        # Each engine PID is one session: reset to a blank slate on restart.
        if _session_io["last_pid"] != pid:
            _proc_io_prev.clear()
            _session_io["last_pid"] = pid
            _session_io["startup_read_bytes"] = rb
            _session_io["startup_write_bytes"] = wb
            _session_io["peak_read_bps"] = 0
            _session_io["peak_write_bps"] = 0
        startup_rb = _session_io["startup_read_bytes"]
        startup_wb = _session_io["startup_write_bytes"]
        if startup_rb is None:
            startup_rb = rb
            _session_io["startup_read_bytes"] = rb
        if startup_wb is None:
            startup_wb = wb
            _session_io["startup_write_bytes"] = wb

        prev = _proc_io_prev.get(pid)
        _proc_io_prev[pid] = (ts, rb, wb, rc, wc)
        if prev is not None:
            dt = ts - prev[0]
            if dt >= 0.2:
                drb = rb - prev[1]
                dwb = wb - prev[2]
                drc = rc - prev[3]
                dwc = wc - prev[4]
                if drb >= 0:
                    read_bps = int(drb / dt)
                    if read_bps > _session_io["peak_read_bps"]:
                        _session_io["peak_read_bps"] = read_bps
                if dwb >= 0:
                    write_bps = int(dwb / dt)
                    if write_bps > _session_io["peak_write_bps"]:
                        _session_io["peak_write_bps"] = write_bps
                if drc >= 0:
                    read_iops = round(drc / dt, 1)
                if dwc >= 0:
                    write_iops = round(dwc / dt, 1)
                if drb > 0 and drc > 0:
                    avg_read_kb = round((drb / drc) / 1024.0, 1)

        peak_rb = _session_io["peak_read_bps"]
        peak_wb = _session_io["peak_write_bps"]

    return {
        "read_bytes_total": rb,
        "write_bytes_total": wb,
        "startup_read_bytes": startup_rb,
        "startup_write_bytes": startup_wb,
        "runtime_read_bytes": max(0, rb - startup_rb),
        "runtime_write_bytes": max(0, wb - startup_wb),
        "read_ops_total": rc,
        "write_ops_total": wc,
        "read_bytes_per_s": read_bps,
        "write_bytes_per_s": write_bps,
        "peak_read_bytes_per_s": peak_rb or None,
        "peak_write_bytes_per_s": peak_wb or None,
        "read_iops": read_iops,
        "write_iops": write_iops,
        "avg_read_kb": avg_read_kb,
    }


def _fetch_engine_process_vram(pid: int) -> int | None:
    try:
        if sys.platform == "win32":
            # WDDM reports N/A in nvidia-smi --query-compute-apps; use Windows GPU Process Memory counter.
            cmd = [
                "powershell", "-NoProfile", "-NonInteractive", "-Command",
                f"(Get-Counter '\\GPU Process Memory(pid_{pid}_*)\\Dedicated Usage' -ErrorAction SilentlyContinue"
                f").CounterSamples | Measure-Object -Property CookedValue -Sum | Select-Object -ExpandProperty Sum",
            ]
            out = subprocess.check_output(cmd, timeout=2.5, stderr=subprocess.DEVNULL, text=True).strip()
            if out:
                n = int(round(float(out)))
                if n >= 0:
                    return n
        else:
            cmd = ["nvidia-smi", "--query-compute-apps=pid,used_memory", "--format=csv,noheader,nounits"]
            out = subprocess.check_output(cmd, timeout=1.5, stderr=subprocess.DEVNULL, text=True)
            total_mib = 0
            found = False
            for line in out.splitlines():
                parts = [x.strip() for x in line.split(",")]
                if len(parts) >= 2 and parts[0].isdigit() and int(parts[0]) == pid:
                    if parts[1].isdigit():
                        total_mib += int(parts[1])
                        found = True
            if found:
                return total_mib * MIB
    except Exception:
        return None
    return None


def engine_process_vram_bytes(pid: int | None, *, now: float | None = None, blocking: bool = False) -> int | None:
    """Best-effort dedicated GPU VRAM bytes used by a single engine PID (cached 5s, non-blocking on refresh)."""
    if not isinstance(pid, int) or pid <= 0:
        return None
    ts = time.monotonic() if now is None else now
    with _proc_vram_lock:
        cached = _proc_vram_cache.get(pid)
        if cached is not None and (ts - cached[0]) < PROC_VRAM_TTL_S:
            return cached[1]
        cached_val = cached[1] if cached is not None else None
        if not blocking and sys.platform == "win32":
            if pid not in _proc_vram_refreshing:
                _proc_vram_refreshing.add(pid)

                def _bg() -> None:
                    val = _fetch_engine_process_vram(pid)
                    with _proc_vram_lock:
                        if len(_proc_vram_cache) > 8:
                            _proc_vram_cache.clear()
                        _proc_vram_cache[pid] = (time.monotonic(), val)
                        _proc_vram_refreshing.discard(pid)

                threading.Thread(target=_bg, name="strata-proc-vram", daemon=True).start()
            return cached_val

    val = _fetch_engine_process_vram(pid)
    with _proc_vram_lock:
        if len(_proc_vram_cache) > 8:
            _proc_vram_cache.clear()
        _proc_vram_cache[pid] = (ts, val)
    return val

_EXPERTS_RE = re.compile(r"(\d+)\s+of\s+(\d+)\s+routed experts in VRAM(?:.*?,\s*(\d+)\s+CPU threads)?")
_CONV_DISK_RE = re.compile(r"conversation disk cache:\s*ready\s*\(([^,]+),\s*quota=(\d+)\s*MiB.*?indexed=(\d+)\)")
_VRAM_RESIZE_RE = re.compile(r"VRAM\s+(\d+)\s+MiB kept free:\s*the expert cache\s+(\d+)\s*->\s*(\d+)\s+of\s+(\d+)\s+experts")
_SECRET_ENV_RE = re.compile(r"(KEY|TOKEN|SECRET|PASS|AUTH)", re.IGNORECASE)


def _safe_int(v) -> int | None:
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        return None
    n = int(v)
    return n if n >= 0 else None


def _arg_present(args: list, flags: tuple[str, ...]) -> bool:
    if not isinstance(args, list):
        return False
    for item in args:
        if isinstance(item, str) and (item in flags or any(item.startswith(f + "=") for f in flags)):
            return True
    return False


def _arg_values(args: list, flags: tuple[str, ...]) -> list[str]:
    out: list[str] = []
    if not isinstance(args, list):
        return out
    n = len(args)
    for i, item in enumerate(args):
        if not isinstance(item, str):
            continue
        if item in flags and i + 1 < n and isinstance(args[i + 1], str):
            if not args[i + 1].startswith("--"):
                out.append(args[i + 1])
        else:
            for fl in flags:
                prefix = fl + "="
                if item.startswith(prefix):
                    out.append(item[len(prefix):])
                    break
    return out


def _first_arg(args: list, flags: tuple[str, ...]) -> str | None:
    vals = _arg_values(args, flags)
    return vals[0] if vals else None


def _resolve_existing(raw: str | None, base_dir: Path | None) -> Path | None:
    if not raw or not isinstance(raw, str):
        return None
    s = raw.strip()
    if not s or s in ("0", "1", "true", "false", "auto", "none", "off"):
        return None
    p = Path(s)
    if not p.is_absolute() and base_dir is not None:
        p = base_dir / p
    try:
        if not p.exists():
            return None
        return p.resolve()
    except OSError:
        return None


def _path_size_bytes(path: Path) -> int | None:
    try:
        if path.is_file():
            return path.stat().st_size
        if path.is_dir():
            total = 0
            for entry in os.scandir(path):
                try:
                    if entry.is_file(follow_symlinks=False):
                        total += entry.stat(follow_symlinks=False).st_size
                except OSError:
                    continue
            return total
    except OSError:
        return None
    return None


def _cfg_mtime(config_path: str | Path | None) -> float | None:
    if not config_path:
        return None
    try:
        return Path(config_path).stat().st_mtime
    except OSError:
        return None


def scan_conv_cache_dir(cache_dir: str | Path | None, *, now: float | None = None) -> dict:
    """Scan a POLYCNV1 conversation disk cache directory and group usage by binds ID."""
    if not cache_dir:
        return {}
    key = str(cache_dir)
    ts = time.monotonic() if now is None else now
    with _conv_dir_cache_lock:
        cached = _conv_dir_cache.get(key)
        if cached is not None and (ts - cached[0]) < DISK_CACHE_TTL_S:
            return cached[1]

    p = Path(cache_dir)
    if not p.exists() or not p.is_dir():
        return {"dir": key, "used_bytes": 0, "file_count": 0, "groups": []}

    groups: dict[str, dict] = {}
    total_bytes = 0
    file_count = 0
    try:
        for entry in os.scandir(p):
            if entry.name.startswith("."):
                continue
            try:
                if not entry.is_file(follow_symlinks=False):
                    continue
                size = entry.stat(follow_symlinks=False).st_size
            except OSError:
                continue
            file_count += 1
            total_bytes += size
            binds = "unknown"
            row_bytes = None
            tokens = None
            try:
                with open(entry.path, "rb") as f:
                    buf = f.read(64)
                if len(buf) == 64 and buf[:8] == b"POLYCNV1":
                    binds_val, row_b, _, tok_val = struct.unpack_from("<QQQQ", buf, 8)
                    binds = f"{binds_val:016x}"
                    row_bytes = int(row_b)
                    tokens = int(tok_val)
            except OSError:
                pass
            g = groups.setdefault(binds, {"binds": binds, "row_bytes": row_bytes, "files": 0, "bytes": 0, "tokens": 0})
            g["files"] += 1
            g["bytes"] += size
            if tokens is not None:
                g["tokens"] += tokens
            if g["row_bytes"] is None and row_bytes is not None:
                g["row_bytes"] = row_bytes
    except OSError:
        pass

    result = {
        "dir": key,
        "used_bytes": total_bytes,
        "file_count": file_count,
        "groups": sorted(groups.values(), key=lambda x: x["bytes"], reverse=True)[:16],
    }
    with _conv_dir_cache_lock:
        if len(_conv_dir_cache) > 8:
            _conv_dir_cache.clear()
        _conv_dir_cache[key] = (ts, result)
    return result


def disk_breakdown(cfg: dict | None, config_path: str | Path | None = None,
                   *, now: float | None = None) -> dict:
    """Return on-disk sizes for configured model, PLE/engram, mmproj, draft/MTP, vocab, n-gram, and profile files."""
    if not isinstance(cfg, dict):
        return {"items": [], "total_bytes": 0}

    key = (str(config_path or ""), _cfg_mtime(config_path))
    ts = time.monotonic() if now is None else now
    if config_path:
        with _disk_cache_lock:
            cached = _disk_cache.get(key)
            if cached is not None and (ts - cached[0]) < DISK_CACHE_TTL_S:
                return cached[1]

    base_dir = Path(config_path).parent if config_path else None
    args = cfg.get("args") if isinstance(cfg.get("args"), list) else []
    vision_cfg = cfg.get("vision") if isinstance(cfg.get("vision"), dict) else {}

    candidates: list[tuple[str, str, str | None]] = [
        ("model", "Model", cfg.get("gguf") or cfg.get("model_path")),
    ]
    for v in _arg_values(args, ("--model", "--gguf", "-m")):
        candidates.append(("model", "Model", v))

    candidates.append(("ple", "PLE / Engram", cfg.get("ple_gguf")))
    for v in _arg_values(args, ("--ple-gguf",)):
        candidates.append(("ple", "PLE / Engram", v))

    candidates.append(("mmproj", "Vision (mmproj)", vision_cfg.get("mmproj") or cfg.get("mmproj")))
    for v in _arg_values(args, ("--mmproj",)):
        candidates.append(("mmproj", "Vision (mmproj)", v))

    candidates.append(("draft", "MTP / Draft", cfg.get("mtp_path") or cfg.get("draft_model")))
    for v in _arg_values(args, ("--mtp", "--draft", "--draft-model", "--dflash", "--dmtp")):
        candidates.append(("draft", "MTP / Draft", v))

    for v in _arg_values(args, ("--draft-vocab-file",)):
        candidates.append(("draft_vocab", "Draft vocab", v))

    candidates.append(("ngram", "N-gram / Lookup", cfg.get("ngram_path") or cfg.get("lookup_table")))
    for v in _arg_values(args, ("--ngram", "--lookup-table", "--ngram-table")):
        candidates.append(("ngram", "N-gram / Lookup", v))

    exp_save = cfg.get("expert_profile_save")
    if isinstance(exp_save, str):
        candidates.append(("expert_profile", "Expert profile", exp_save))
    elif isinstance(exp_save, dict) and isinstance(exp_save.get("path"), str):
        candidates.append(("expert_profile", "Expert profile", exp_save.get("path")))
    for v in _arg_values(args, ("--expert-profile-save", "--expert-profile")):
        candidates.append(("expert_profile", "Expert profile", v))

    for v in _arg_values(args, ("--shared-prefix-dir",)):
        candidates.append(("shared_prefix", "Shared prefix dir", v))

    seen: set[Path] = set()
    items: list[dict] = []
    total = 0
    for comp_key, label, raw in candidates:
        resolved = _resolve_existing(raw, base_dir)
        if resolved is None or resolved in seen:
            continue
        size = _path_size_bytes(resolved)
        if size is None:
            continue
        seen.add(resolved)
        total += size
        items.append({
            "key": comp_key,
            "label": label,
            "name": resolved.name,
            "path": str(resolved),
            "bytes": size,
        })

    result = {"items": items, "total_bytes": total}
    if config_path:
        with _disk_cache_lock:
            if len(_disk_cache) > 16:
                _disk_cache.clear()
            _disk_cache[key] = (ts, result)
    return result


def profile_summary(cfg: dict | None) -> dict | None:
    """Build a sanitized summary of active engine args, cache budgets, and tuning flags."""
    if not isinstance(cfg, dict):
        return None
    args = cfg.get("args") if isinstance(cfg.get("args"), list) else []
    env = cfg.get("env") if isinstance(cfg.get("env"), dict) else {}

    has_ple_gguf = bool(_first_arg(args, ("--ple-gguf",)) or cfg.get("ple_gguf"))
    ple_direct = _arg_present(args, ("--ple-direct",))
    ple_mmap = _arg_present(args, ("--ple-mmap",))
    if ple_direct:
        ple_mode = "direct"
    elif ple_mmap or has_ple_gguf:
        ple_mode = "mmap"
    else:
        ple_mode = "embedded"

    kv_block_cache = _arg_present(args, ("--kv-block-cache",))
    kv_block_val = _first_arg(args, ("--kv-block-cache",))
    conv_cache_dir = _first_arg(args, ("--conversation-cache-dir",))
    conv_cache_mib = _safe_int(int(v)) if (v := _first_arg(args, ("--conversation-cache-mib",))) and v.isdigit() else None
    conv_min_free = _first_arg(args, ("--conversation-cache-min-free-mib",))
    conv_disk_mib = _first_arg(args, ("--conversation-cache-disk-mib",))
    shared_prefix_mib = _first_arg(args, ("--shared-prefix-mib",))
    vram_reserve_mib = _first_arg(args, ("--vram-reserve-mib",))
    threads = _first_arg(args, ("--threads",))
    max_ctx = _first_arg(args, ("--max-context",))
    batch_val = _first_arg(args, ("--batch", "--slots")) or (str(cfg.get("parallel")) if cfg.get("parallel") else None)
    batch_mtp = _first_arg(args, ("--batch-mtp",))
    stage_ring = _first_arg(args, ("--stage-ring",))
    stage_next = _first_arg(args, ("--stage-next",))
    snap_dtype = _first_arg(args, ("--snap-dtype",))
    kv_fmt = _first_arg(args, ("--kv",))
    draft_head_q4 = _arg_present(args, ("--draft-head-q4",))
    vram_pool = _arg_present(args, ("--vram-pool",))
    draft_vocab = bool(_first_arg(args, ("--draft-vocab-file",)))
    ram_keep_gib = env.get("STRATA_RAM_KEEP_GIB")

    env_flags: list[dict] = []
    for k in sorted(env.keys()):
        if not isinstance(k, str) or not k.startswith("STRATA_"):
            continue
        if _SECRET_ENV_RE.search(k):
            continue
        env_flags.append({"name": k, "value": str(env[k])})

    return {
        "display_name": cfg.get("display_name") or cfg.get("model_name"),
        "arch": cfg.get("arch"),
        "kv_format": kv_fmt,
        "kv_block_cache": (kv_block_val if kv_block_val else "on") if kv_block_cache else "off",
        "ple_mode": ple_mode,
        "has_ple_gguf": has_ple_gguf,
        "vram_pool": vram_pool,
        "vram_reserve_mib": int(vram_reserve_mib) if vram_reserve_mib and vram_reserve_mib.isdigit() else None,
        "max_context": int(max_ctx) if max_ctx and max_ctx.isdigit() else None,
        "threads": int(threads) if threads and threads.isdigit() else None,
        "batch": int(batch_val) if batch_val and batch_val.isdigit() else None,
        "batch_mtp": batch_mtp,
        "draft_head_q4": draft_head_q4,
        "draft_vocab": draft_vocab,
        "stage_ring": stage_ring,
        "stage_next": stage_next,
        "snap_dtype": snap_dtype,
        "conv_cache_mib": conv_cache_mib,
        "conv_cache_min_free_mib": int(conv_min_free) if conv_min_free and conv_min_free.isdigit() else None,
        "conv_cache_disk_mib": int(conv_disk_mib) if conv_disk_mib and conv_disk_mib.isdigit() else None,
        "conv_cache_dir": conv_cache_dir,
        "shared_prefix_mib": int(shared_prefix_mib) if shared_prefix_mib and shared_prefix_mib.isdigit() else None,
        "ram_keep_gib": ram_keep_gib,
        "io_threads": env.get("STRATA_IO_THREADS"),
        "effort_position": cfg.get("effort_position"),
        "reasoning_loop_recovery": cfg.get("reasoning_loop_recovery"),
        "env_flags": env_flags,
    }


def process_rss_bytes(proc) -> int | None:
    """Return resident set size (RSS) in bytes for a subprocess-like object, or None."""
    pid = getattr(proc, "pid", None)
    if not isinstance(pid, int) or pid <= 0:
        return None
    try:
        import psutil  # type: ignore
        return _safe_int(psutil.Process(pid).memory_info().rss)
    except Exception:
        return None


def parse_engine_log_facts(log_path: str | Path | None, *, now: float | None = None) -> dict:
    """Extract expert residency and conversation disk cache facts from the engine startup log."""
    if not log_path:
        return {}
    try:
        p = Path(log_path)
        size = p.stat().st_size
    except OSError:
        return {}
    ts = time.monotonic() if now is None else now
    key = (str(p), size)
    with _log_cache_lock:
        cached = _log_cache.get(key)
        if cached is not None and (ts - cached[0]) < DISK_CACHE_TTL_S:
            return cached[1]

    facts: dict = {}
    try:
        max_bytes = 65536
        with p.open("rb") as f:
            if size > max_bytes:
                f.seek(size - max_bytes)
            text = f.read(max_bytes).decode("utf-8", errors="replace")
            for m in _EXPERTS_RE.finditer(text):
                facts["experts_vram"] = int(m.group(1))
                facts["experts_total"] = int(m.group(2))
                if m.group(3):
                    facts["cpu_threads"] = int(m.group(3))
            for m in _CONV_DISK_RE.finditer(text):
                facts["conv_cache_dir"] = m.group(1).strip()
                facts["conv_cache_quota_mib"] = int(m.group(2))
                facts["conv_cache_indexed"] = int(m.group(3))
            resizes = 0
            shrinks = 0
            evicted = 0
            refilled = 0
            last_resize = None
            for m in _VRAM_RESIZE_RE.finditer(text):
                before_e = int(m.group(2))
                after_e = int(m.group(3))
                resizes += 1
                if after_e < before_e:
                    shrinks += 1
                    evicted += (before_e - after_e)
                elif after_e > before_e:
                    refilled += (after_e - before_e)
                last_resize = {"reserve_mib": int(m.group(1)), "before": before_e, "after": after_e, "total": int(m.group(4))}
            if resizes:
                facts["vram_resizes"] = resizes
                facts["vram_shrinks"] = shrinks
                facts["vram_experts_evicted"] = evicted
                facts["vram_experts_refilled"] = refilled
                facts["vram_last_resize"] = last_resize
            # If long logs pushed startup lines out of the tail window, fall back to the head 32 KiB.
            if size > max_bytes and ("experts_total" not in facts or "conv_cache_quota_mib" not in facts):
                f.seek(0)
                head = f.read(32768).decode("utf-8", errors="replace")
                if "experts_total" not in facts:
                    for m in _EXPERTS_RE.finditer(head):
                        facts["experts_vram"] = int(m.group(1))
                        facts["experts_total"] = int(m.group(2))
                        if m.group(3):
                            facts["cpu_threads"] = int(m.group(3))
                if "conv_cache_quota_mib" not in facts:
                    for m in _CONV_DISK_RE.finditer(head):
                        facts["conv_cache_dir"] = m.group(1).strip()
                        facts["conv_cache_quota_mib"] = int(m.group(2))
                        facts["conv_cache_indexed"] = int(m.group(3))
    except OSError:
        facts = {}

    with _log_cache_lock:
        if len(_log_cache) > 16:
            _log_cache.clear()
        _log_cache[key] = (ts, facts)
    return facts


def build_breakdown(*, engine_info: dict | None, hardware: dict | None,
                    conversation_cache: dict | None = None,
                    engine_obj=None, vision_obj=None,
                    cfg: dict | None = None,
                    config_path: str | Path | None = None) -> dict:
    """Assemble the per-component VRAM / RAM / disk / expert / profile breakdown dict for GET /metrics."""
    eng = engine_info if isinstance(engine_info, dict) else {}
    hw = hardware if isinstance(hardware, dict) else {}
    cc = conversation_cache if isinstance(conversation_cache, dict) else {}

    gpu_used = _safe_int(hw.get("gpu_mem_used"))
    gpu_total = _safe_int(hw.get("gpu_mem_total"))
    eng_vram_mib = _safe_int(eng.get("vram_used_mib"))
    exp_cache_mib = _safe_int(eng.get("expert_cache_mib"))
    vram_free_mib = _safe_int(eng.get("vram_free_mib"))

    eng_vram_bytes = eng_vram_mib * MIB if eng_vram_mib is not None else None
    exp_cache_bytes = _safe_int(eng.get("mem_experts_bytes"))
    if exp_cache_bytes is None and exp_cache_mib is not None:
        exp_cache_bytes = exp_cache_mib * MIB
    vram_free_bytes = vram_free_mib * MIB if vram_free_mib is not None else None

    # Exact engine-reported component bytes (Phase 2 strata-poly INFO fields; None on older engines)
    def _mem_bytes(key_bytes: str, key_mib: str) -> int | None:
        b = _safe_int(eng.get(key_bytes))
        if b is not None:
            return b
        m = _safe_int(eng.get(key_mib))
        return m * MIB if m is not None else None

    kv_mapped_bytes = _mem_bytes("mem_kv_bytes", "mem_kv_mib")
    vpool_bytes = _mem_bytes("mem_vpool_bytes", "mem_vpool_mib")
    stage_bytes = _mem_bytes("mem_stage_bytes", "mem_stage_mib")
    carry_bytes = _mem_bytes("mem_carry_bytes", "mem_carry_mib")
    prompt_buf_bytes = _mem_bytes("mem_prompt_bytes", "mem_prompt_mib")
    work_buf_bytes = _mem_bytes("mem_work_bytes", "mem_work_mib")
    cuda_agg_bytes = _mem_bytes("mem_agg_bytes", "mem_agg_mib")
    dmtp_bytes = _mem_bytes("mem_dmtp_bytes", "mem_dmtp_mib")
    screen_bytes = _mem_bytes("mem_screen_bytes", "mem_screen_mib")
    dev_alloc_bytes = _safe_int(eng.get("mem_dev_alloc_bytes"))
    subsys_vram_bytes = _safe_int(eng.get("mem_subsys_vram_bytes"))
    mtp_dense_bytes = _safe_int(eng.get("mem_mtp_dense_bytes"))

    scratch_buffers_bytes = None
    buf_parts = [x for x in (stage_bytes, carry_bytes, prompt_buf_bytes, work_buf_bytes, cuda_agg_bytes) if x is not None]
    if buf_parts:
        scratch_buffers_bytes = sum(buf_parts)

    draft_bytes = None
    draft_parts = [x for x in (dmtp_bytes, screen_bytes) if x is not None]
    if draft_parts:
        draft_bytes = sum(draft_parts)

    # dev_allocs includes dmtp/screen when allocated through dmalloc() and mtp_dense_bytes inside dense_.
    dense_weights_bytes = None
    if dev_alloc_bytes is not None:
        dense_weights_bytes = max(0, dev_alloc_bytes - (dmtp_bytes or 0) - (screen_bytes or 0) - (mtp_dense_bytes or 0))

    engine_pid = getattr(getattr(engine_obj, "proc", None), "pid", None) if engine_obj is not None else None
    engine_nvml_vram_bytes = engine_process_vram_bytes(engine_pid) if isinstance(engine_pid, int) else None

    vram_ref = eng_vram_bytes if (eng_vram_bytes is not None and eng_vram_bytes > 0) else gpu_used
    other_vram_bytes = None
    if vram_ref is not None and exp_cache_bytes is not None:
        other_vram_bytes = max(0, vram_ref - exp_cache_bytes)
    accounted_engine_vram = (
        (exp_cache_bytes or 0)
        + (kv_mapped_bytes or 0)
        + (vpool_bytes or 0)
        + (scratch_buffers_bytes or 0)
        + (draft_bytes or 0)
        + (dense_weights_bytes or 0)
        + (mtp_dense_bytes or 0)
        + (subsys_vram_bytes or 0)
    )
    residual_vram_bytes = None
    if other_vram_bytes is not None and (kv_mapped_bytes is not None or scratch_buffers_bytes is not None or draft_bytes is not None):
        accounted_non_exp = accounted_engine_vram - (exp_cache_bytes or 0)
        residual_vram_bytes = max(0, other_vram_bytes - accounted_non_exp)

    other_apps_vram_bytes = None
    cuda_overhead_bytes = None
    if engine_nvml_vram_bytes is not None and gpu_used is not None and (kv_mapped_bytes is not None or dense_weights_bytes is not None):
        other_apps_vram_bytes = max(0, gpu_used - engine_nvml_vram_bytes)
        cuda_overhead_bytes = max(0, engine_nvml_vram_bytes - accounted_engine_vram)

    vision_alive = False
    vision_device = None
    vision_rss = None
    vision_elastic_mib = None
    if vision_obj is not None:
        try:
            alive_fn = getattr(vision_obj, "alive", None)
            vision_alive = bool(alive_fn()) if callable(alive_fn) else bool(getattr(vision_obj, "proc", None))
        except Exception:
            vision_alive = False
        on_cpu = getattr(vision_obj, "on_cpu", None)
        if isinstance(on_cpu, bool):
            vision_device = "cpu" if on_cpu else "gpu"
        if vision_alive:
            vision_rss = process_rss_bytes(getattr(vision_obj, "proc", None))
        if getattr(vision_obj, "elastic", False) and vision_device != "cpu":
            vision_elastic_mib = _safe_int(getattr(vision_obj, "elastic_mib", None))

    engine_rss = process_rss_bytes(getattr(engine_obj, "proc", None)) if engine_obj is not None else None

    # Exact engine-reported host RAM allocations (mem_ram_*_bytes; None on older engines).
    # Important: when mirror_blocks_ (ram_pinned_bytes) is active, it holds the host copy of the
    # offloaded experts (outside_bytes_) and drops the file-mapped expert pages from the working set.
    # Never add ram_experts_bytes + ram_pinned_bytes together or you double-count offloaded experts.
    ram_experts_bytes = _safe_int(eng.get("mem_ram_experts_bytes"))
    ram_pinned_bytes = _safe_int(eng.get("mem_ram_pinned_bytes"))
    ram_cold_lut_bytes = _safe_int(eng.get("mem_ram_cold_lut_bytes"))
    ram_row_ring_bytes = _safe_int(eng.get("mem_ram_row_ring_bytes"))
    ram_pool_bytes = _safe_int(eng.get("mem_ram_pool_bytes"))
    ram_host_kv_bytes = _safe_int(eng.get("mem_ram_host_kv_bytes"))
    ram_ple_mapped_bytes = _safe_int(eng.get("mem_ram_ple_mapped_bytes"))
    exact_ram = any(x is not None for x in (ram_experts_bytes, ram_pinned_bytes, ram_cold_lut_bytes, ram_row_ring_bytes))
    ram_mirror_covers_experts = bool(ram_pinned_bytes and ram_pinned_bytes > 0)
    ram_other_engine_bytes = None
    if engine_rss is not None and exact_ram:
        if ram_mirror_covers_experts:
            known_in_rss = (
                (ram_pinned_bytes or 0)
                + (ram_cold_lut_bytes or 0)
                + (ram_row_ring_bytes or 0)
                + (ram_host_kv_bytes or 0)
            )
        else:
            known_in_rss = (
                min(engine_rss, ram_experts_bytes or 0)
                + (ram_cold_lut_bytes or 0)
                + (ram_row_ring_bytes or 0)
                + (ram_host_kv_bytes or 0)
            )
        ram_other_engine_bytes = max(0, engine_rss - known_in_rss)

    cc_bytes = _safe_int(cc.get("bytes")) if cc.get("enabled") else None
    cc_budget_mib = _safe_int(cc.get("budget_mib")) if cc.get("enabled") else None

    log_facts = parse_engine_log_facts(getattr(engine_obj, "log_path", None)) if engine_obj is not None else {}
    experts_vram = _safe_int(eng.get("expert_slots"))
    if experts_vram is None:
        experts_vram = _safe_int(log_facts.get("experts_vram"))
    experts_total = _safe_int(eng.get("experts"))
    if experts_total is None:
        experts_total = _safe_int(log_facts.get("experts_total"))
    experts_offloaded = None
    if experts_total is not None and experts_vram is not None and experts_total >= experts_vram:
        experts_offloaded = experts_total - experts_vram

    prof = profile_summary(cfg)
    disk = dict(disk_breakdown(cfg, config_path))
    conv_dir = log_facts.get("conv_cache_dir") or (prof.get("conv_cache_dir") if prof else None)
    quota_mib = log_facts.get("conv_cache_quota_mib")
    if quota_mib is None and prof:
        quota_mib = prof.get("conv_cache_disk_mib")
    if quota_mib is not None:
        disk["conv_cache_quota_bytes"] = int(quota_mib) * MIB
        disk["conv_cache_indexed"] = _safe_int(log_facts.get("conv_cache_indexed"))
    if conv_dir:
        disk["conv_cache_dir"] = conv_dir
        conv_scan = scan_conv_cache_dir(conv_dir)
        if conv_scan:
            disk["conv_cache_used_bytes"] = conv_scan.get("used_bytes", 0)
            disk["conv_cache_files"] = conv_scan.get("file_count", 0)
            disk["conv_cache_groups"] = conv_scan.get("groups", [])

    kv_quant = eng.get("kv") or (prof.get("kv_format") if prof else None)
    ple_active = eng.get("ple_direct")
    if ple_active == 1:
        ple_mode = "direct"
    elif ple_active == 0:
        ple_mode = "mmap" if (prof and prof.get("has_ple_gguf")) else "embedded"
    else:
        ple_mode = prof.get("ple_mode") if prof else None

    vision_mmproj_disk_bytes = None
    ple_disk_bytes = None
    for it in disk.get("items", []):
        if it.get("key") == "mmproj" and vision_mmproj_disk_bytes is None:
            vision_mmproj_disk_bytes = _safe_int(it.get("bytes"))
        elif it.get("key") == "ple" and ple_disk_bytes is None:
            ple_disk_bytes = _safe_int(it.get("bytes"))
    if ram_ple_mapped_bytes is None and ple_mode == "mmap" and ple_disk_bytes:
        ram_ple_mapped_bytes = ple_disk_bytes

    ram_lists = system_ram_standby_bytes()
    eng_io = engine_io_snapshot(getattr(engine_obj, "proc", None)) if engine_obj is not None else {}
    vis_io = {}
    if vision_alive and vision_obj is not None:
        vproc = getattr(vision_obj, "proc", None)
        vpid = getattr(vproc, "pid", None)
        if isinstance(vpid, int) and vpid > 0:
            try:
                import psutil  # type: ignore
                vc = psutil.Process(vpid).io_counters()
                vis_io = {
                    "read_bytes_total": int(getattr(vc, "read_bytes", 0)),
                    "write_bytes_total": int(getattr(vc, "write_bytes", 0)),
                }
            except Exception:
                vis_io = {}

    return {
        "vram": {
            "gpu_used_bytes": gpu_used,
            "gpu_total_bytes": gpu_total,
            "engine_vram_used_bytes": eng_vram_bytes,
            "engine_nvml_vram_bytes": engine_nvml_vram_bytes,
            "expert_cache_bytes": exp_cache_bytes,
            "expert_slots": _safe_int(eng.get("expert_slots")),
            "vram_free_bytes": vram_free_bytes,
            "other_vram_bytes": other_vram_bytes,
            "other_apps_vram_bytes": other_apps_vram_bytes,
            "cuda_overhead_bytes": cuda_overhead_bytes,
            "kv_mapped_bytes": kv_mapped_bytes,
            "vpool_bytes": vpool_bytes,
            "stage_bytes": stage_bytes,
            "carry_bytes": carry_bytes,
            "prompt_buf_bytes": prompt_buf_bytes,
            "work_buf_bytes": work_buf_bytes,
            "cuda_agg_bytes": cuda_agg_bytes,
            "scratch_buffers_bytes": scratch_buffers_bytes,
            "dmtp_bytes": dmtp_bytes,
            "screen_bytes": screen_bytes,
            "draft_bytes": draft_bytes,
            "dev_alloc_bytes": dev_alloc_bytes,
            "dense_weights_bytes": dense_weights_bytes,
            "mtp_dense_bytes": mtp_dense_bytes,
            "subsys_vram_bytes": subsys_vram_bytes,
            "residual_vram_bytes": residual_vram_bytes,
            "exact_engine_breakdown": kv_mapped_bytes is not None,
            "kv_quant": kv_quant,
            "kv_resident_tokens": _safe_int(eng.get("kv_resident")),
            "max_context": _safe_int(eng.get("max_context")),
            "vision_device": vision_device,
            "vision_alive": vision_alive,
            "vision_elastic_mib": vision_elastic_mib,
            "vision_mmproj_disk_bytes": vision_mmproj_disk_bytes,
        },
        "ram": {
            "system_used_bytes": _safe_int(hw.get("ram_used")),
            "system_total_bytes": _safe_int(hw.get("ram_total")),
            "engine_rss_bytes": engine_rss,
            "ram_experts_bytes": ram_experts_bytes,
            "ram_pinned_bytes": ram_pinned_bytes,
            "ram_cold_lut_bytes": ram_cold_lut_bytes,
            "ram_row_ring_bytes": ram_row_ring_bytes,
            "ram_pool_bytes": ram_pool_bytes,
            "ram_host_kv_bytes": ram_host_kv_bytes,
            "ram_ple_mapped_bytes": ram_ple_mapped_bytes,
            "ram_other_engine_bytes": ram_other_engine_bytes,
            "ram_mirror_covers_experts": ram_mirror_covers_experts,
            "exact_engine_ram": exact_ram,
            "vision_rss_bytes": vision_rss,
            "vision_device": vision_device,
            "vision_elastic_mib": vision_elastic_mib,
            "vision_alive": vision_alive,
            "vision_mmproj_disk_bytes": vision_mmproj_disk_bytes,
            "conversation_cache_bytes": cc_bytes,
            "conversation_cache_budget_bytes": cc_budget_mib * MIB if cc_budget_mib is not None else None,
            "standby_bytes": ram_lists.get("standby_bytes"),
            "free_zero_bytes": ram_lists.get("free_zero_bytes"),
            "modified_bytes": ram_lists.get("modified_bytes"),
            "ple_mode": ple_mode,
        },
        "io": eng_io or None,
        "vision_io": vis_io or None,
        "vram_cache_events": {
            "resizes": log_facts.get("vram_resizes", 0),
            "shrinks": log_facts.get("vram_shrinks", 0),
            "experts_evicted": log_facts.get("vram_experts_evicted", 0),
            "experts_refilled": log_facts.get("vram_experts_refilled", 0),
            "last_resize": log_facts.get("vram_last_resize"),
        },
        "experts": {
            "vram": experts_vram,
            "total": experts_total,
            "offloaded": experts_offloaded,
            "cpu_threads": _safe_int(eng.get("pool_workers")) or _safe_int(log_facts.get("cpu_threads")),
        },
        "disk": disk,
        "profile": prof,
    }
