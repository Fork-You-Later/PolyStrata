"""serve/test_memory_breakdown.py - Tests for per-component VRAM, RAM, and disk breakdown
and Monitor UI helpers (decodeThrottleReasons, renderMemoryBreakdown, bottleneck details).

    python -m unittest terminal/serve/test_memory_breakdown.py -v
"""
from __future__ import annotations

import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
WEB = Path(__file__).resolve().parent / "web"
NODE = shutil.which("node")
sys.path.insert(0, str(ROOT))

from serve import memory_breakdown  # noqa: E402
from serve.frontend import ChatTemplate  # noqa: E402
from serve.server import ByteTokenizer, MockEngine, Service  # noqa: E402

MIB = 1024 * 1024
GIB = 1024 ** 3


def function_source(text: str, name: str) -> str:
    start = text.index(f"function {name}(")
    end = text.index("\n}\n", start) + 3
    return text[start:end]


class MemoryBreakdownTests(unittest.TestCase):
    def test_disk_breakdown_stats_and_dedups_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            model = root / "model.gguf"
            mmproj = root / "mmproj.gguf"
            mtp = root / "mtp.gguf"
            ngram = root / "ngrams.bin"
            prof = root / "profile.bin"
            model.write_bytes(b"a" * 4096)
            mmproj.write_bytes(b"b" * 2048)
            mtp.write_bytes(b"c" * 1024)
            ngram.write_bytes(b"d" * 512)
            prof.write_bytes(b"e" * 256)
            cfg_path = root / "strata-test.json"
            cfg = {
                "args": ["--model", "model.gguf", "--gguf", str(model), "--mtp", "mtp.gguf", "--ngram", "ngrams.bin"],
                "vision": {"mmproj": "mmproj.gguf"},
                "expert_profile_save": "profile.bin",
            }
            cfg_path.write_text(json.dumps(cfg), encoding="utf-8")

            res = memory_breakdown.disk_breakdown(cfg, cfg_path, now=100.0)
            by_key = {item["key"]: item for item in res["items"]}
            self.assertEqual(set(by_key.keys()), {"model", "mmproj", "draft", "ngram", "expert_profile"})
            self.assertEqual(by_key["model"]["bytes"], 4096)
            self.assertEqual(by_key["mmproj"]["bytes"], 2048)
            self.assertEqual(by_key["draft"]["bytes"], 1024)
            self.assertEqual(by_key["ngram"]["bytes"], 512)
            self.assertEqual(by_key["expert_profile"]["bytes"], 256)
            self.assertEqual(res["total_bytes"], 4096 + 2048 + 1024 + 512 + 256)

    def test_disk_breakdown_ignores_missing_and_flag_booleans(self):
        cfg = {"args": ["--model", "nonexistent.gguf", "--mtp", "1", "--draft", "auto"]}
        res = memory_breakdown.disk_breakdown(cfg, None)
        self.assertEqual(res, {"items": [], "total_bytes": 0})

    def test_build_breakdown_vram_ram_and_vision(self):
        fake_engine = SimpleNamespace(proc=SimpleNamespace(pid=111))
        fake_vision = SimpleNamespace(
            proc=SimpleNamespace(pid=222),
            on_cpu=True,
            elastic=False,
            elastic_mib=2048,
            alive=lambda: True,
        )

        def fake_rss(proc):
            return {111: 6 * GIB, 222: 1 * GIB}.get(getattr(proc, "pid", None))

        with mock.patch.object(memory_breakdown, "process_rss_bytes", side_effect=fake_rss):
            bd = memory_breakdown.build_breakdown(
                engine_info={
                    "vram_used_mib": 10240,
                    "expert_cache_mib": 6144,
                    "expert_slots": 120,
                    "vram_free_mib": 512,
                    "kv": "int8",
                    "kv_resident": 4096,
                    "max_context": 32768,
                },
                hardware={
                    "gpu_mem_used": 11 * GIB,
                    "gpu_mem_total": 12 * GIB,
                    "ram_used": 20 * GIB,
                    "ram_total": 32 * GIB,
                },
                conversation_cache={"enabled": True, "bytes": 2 * GIB, "budget_mib": 8192},
                engine_obj=fake_engine,
                vision_obj=fake_vision,
                cfg=None,
                config_path=None,
            )

        self.assertEqual(bd["vram"]["engine_vram_used_bytes"], 10240 * MIB)
        self.assertEqual(bd["vram"]["expert_cache_bytes"], 6144 * MIB)
        self.assertEqual(bd["vram"]["other_vram_bytes"], (10240 - 6144) * MIB)
        self.assertEqual(bd["vram"]["expert_slots"], 120)
        self.assertEqual(bd["vram"]["kv_quant"], "int8")
        self.assertEqual(bd["ram"]["engine_rss_bytes"], 6 * GIB)
        self.assertEqual(bd["ram"]["vision_rss_bytes"], 1 * GIB)
        self.assertEqual(bd["ram"]["vision_device"], "cpu")
        self.assertTrue(bd["ram"]["vision_alive"])
        self.assertEqual(bd["ram"]["conversation_cache_bytes"], 2 * GIB)
        self.assertEqual(bd["ram"]["conversation_cache_budget_bytes"], 8192 * MIB)

    def test_service_metrics_includes_memory_breakdown(self):
        import threading
        tok = ByteTokenizer()
        eng = MockEngine(tok, "hello", max_context=4096)
        svc = object.__new__(Service)
        svc.status_lock = threading.Lock()
        svc.status = {"busy": False, "queued": 0}
        svc.live_reqs = {}
        svc.history = []
        svc.totals = {"requests": 0, "prompt_tokens": 0, "reused": 0, "output_tokens": 0, "prompt_ms": 0, "decode_ms": 0, "since": 0}
        svc.engine = eng
        svc.model = "test-model"
        svc.reported_ctx = lambda: 4096
        svc.has_vision = lambda: False
        svc.vision = None
        svc.telemetry = None
        svc.conv_log = SimpleNamespace(poll=lambda *a, **kw: {})
        svc.server_ip = None
        svc.config_path = None
        svc._live_state = lambda s, now: {"state": "idle", "queued": 0}
        m = Service.metrics(svc)
        self.assertIn("memory_breakdown", m)
        mb = m["memory_breakdown"]
        self.assertIn("vram", mb)
        self.assertIn("ram", mb)
        self.assertIn("disk", mb)
        self.assertEqual(mb["disk"]["items"], [])

    @unittest.skipIf(NODE is None, "node not installed")
    def test_ui_helpers_throttle_and_memory_breakdown(self):
        app_js = (WEB / "app.js").read_text(encoding="utf-8")
        src = "\n".join([
            function_source(app_js, "decodeThrottleReasons"),
            function_source(app_js, "fmtBytes"),
            function_source(app_js, "renderGaugeTier"),
            function_source(app_js, "renderDiskTier"),
            function_source(app_js, "renderTierCol"),
            function_source(app_js, "renderMemoryBreakdown"),
        ])
        script = f"""
const els = {{}};
const $ = (id) => (els[id] ||= {{ hidden: false, textContent: "", innerHTML: "" }});
const fmt = (n, d = 0) => Number(n).toFixed(d);
const gb = (b, d = 1) => (b / 1073741824).toFixed(d);
let captured = {{}};
const facts = (el, rows) => {{ captured[el === els["mem-vram"] ? "vram" : el === els["mem-ram"] ? "ram" : "disk"] = rows.filter(r => r[1] != null); }};
{src}
const t0 = decodeThrottleReasons(0);
const t1 = decodeThrottleReasons(0x0004 | 0x0040);
renderMemoryBreakdown({{
  vram: {{ gpu_used_bytes: 10 * 1073741824, gpu_total_bytes: 12 * 1073741824, expert_cache_bytes: 6 * 1073741824, expert_slots: 64, other_vram_bytes: 4 * 1073741824 }},
  ram: {{ system_used_bytes: 16 * 1073741824, system_total_bytes: 32 * 1073741824, vision_alive: true, vision_rss_bytes: 1073741824, vision_device: "cpu" }},
  disk: {{ items: [{{ key: "model", label: "Model", bytes: 20 * 1073741824 }}], total_bytes: 20 * 1073741824 }},
}});
console.log(JSON.stringify({{ t0, t1, hidden: els["mem-card"].hidden, sum: els["mem-sum"].textContent, captured }}));
"""
        out = subprocess.check_output([NODE], input=script, text=True)
        data = json.loads(out)
        self.assertEqual(data["t0"], [])
        self.assertEqual(data["t1"], ["SW power cap", "HW thermal"])
        self.assertFalse(data["hidden"])
        self.assertEqual(data["sum"], "20.0 GB files on disk")

    def test_parse_engine_log_facts(self):
        with tempfile.TemporaryDirectory() as tmp:
            log = Path(tmp) / "engine.log"
            log.write_text(
                "strata-poly: loaded in 10.3 s; 6680 of 10496 routed experts in VRAM (7.3 GiB), 6 CPU threads\n"
                "strata-poly: conversation disk cache: ready (C:\\cache, quota=4096 MiB, floor=3072 MiB, indexed=3)\n"
                "strata-poly: VRAM 1280 MiB kept free: the expert cache 6680 -> 5920 of 10496 experts (6.4 of 7.3 GiB), 1300 MiB free now, in 12 ms\n"
                "strata-poly: VRAM 768 MiB kept free: the expert cache 5920 -> 6680 of 10496 experts (7.3 of 7.3 GiB), 800 MiB free now, in 10 ms\n",
                encoding="utf-8",
            )
            facts = memory_breakdown.parse_engine_log_facts(log, now=100.0)
            self.assertEqual(facts["experts_vram"], 6680)
            self.assertEqual(facts["experts_total"], 10496)
            self.assertEqual(facts["cpu_threads"], 6)
            self.assertEqual(facts["conv_cache_quota_mib"], 4096)
            self.assertEqual(facts["conv_cache_indexed"], 3)
            self.assertEqual(facts["vram_resizes"], 2)
            self.assertEqual(facts["vram_shrinks"], 1)
            self.assertEqual(facts["vram_experts_evicted"], 760)
            self.assertEqual(facts["vram_experts_refilled"], 760)

    @unittest.skipIf(NODE is None, "node not installed")
    def test_ui_helpers_stacked_bars(self):
        app_js = (WEB / "app.js").read_text(encoding="utf-8")
        src = "\n".join([
            function_source(app_js, "fmtBytes"),
            function_source(app_js, "renderGaugeTier"),
            function_source(app_js, "renderDiskTier"),
            function_source(app_js, "renderTierCol"),
            function_source(app_js, "renderMemoryBreakdown"),
        ])
        script = f"""
const els = {{}};
const $ = (id) => (els[id] ||= {{ hidden: false, textContent: "", innerHTML: "" }});
const fmt = (n, d = 0) => Number(n).toFixed(d);
const gb = (b, d = 1) => (b / 1073741824).toFixed(d);
{src}
renderMemoryBreakdown({{
  vram: {{ gpu_used_bytes: 11 * 1073741824, gpu_total_bytes: 12 * 1073741824, expert_cache_bytes: 7 * 1073741824, other_vram_bytes: 4 * 1073741824 }},
  ram: {{ system_used_bytes: 18 * 1073741824, system_total_bytes: 48 * 1073741824, engine_rss_bytes: 7 * 1073741824, conversation_cache_bytes: 1 * 1073741824 }},
  experts: {{ vram: 6680, total: 10496, offloaded: 3816, cpu_threads: 6 }},
  disk: {{ items: [{{ key: "model", label: "Model", bytes: 15 * 1073741824 }}], total_bytes: 15 * 1073741824, conv_cache_quota_bytes: 4 * 1073741824 }},
}});
console.log(JSON.stringify({{ vram: els["mem-vram-gauge"].innerHTML, ram: els["mem-ram-gauge"].innerHTML, disk: els["mem-disk"].innerHTML, exp: els["mem-experts"].innerHTML }}));
"""
        out = json.loads(subprocess.check_output([NODE], input=script, text=True))
        self.assertIn("gauge-seg--experts", out["vram"])
        self.assertIn("data-hl=", out["vram"])
        self.assertIn("gauge-seg--experts", out["ram"])
        self.assertIn("data-hl=", out["ram"])
        self.assertIn("Model", out["disk"])
        self.assertIn("data-hl=", out["disk"])
        self.assertIn("6680 in VRAM", out["exp"])

    def test_ple_gguf_and_draft_vocab_disk_tracking(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            model = root / "model.gguf"
            ple = root / "engram.gguf_file"
            vocab = root / "draft_vocab.bin"
            model.write_bytes(b"m" * 1000)
            ple.write_bytes(b"p" * 2000)
            vocab.write_bytes(b"v" * 300)
            cfg = {"args": ["--model", str(model), "--ple-gguf", str(ple), "--draft-vocab-file", str(vocab)]}
            res = memory_breakdown.disk_breakdown(cfg, None)
            by_key = {it["key"]: it["bytes"] for it in res["items"]}
            self.assertEqual(by_key, {"model": 1000, "ple": 2000, "draft_vocab": 300})
            self.assertEqual(res["total_bytes"], 3300)

    def test_scan_conv_cache_dir_polycnv1_headers(self):
        import struct
        with tempfile.TemporaryDirectory() as tmp:
            d = Path(tmp)
            hdr1 = b"POLYCNV1" + struct.pack("<QQQQ", 0xABCDEF01, 576, 0, 12000) + b"\x00" * 24
            hdr2 = b"POLYCNV1" + struct.pack("<QQQQ", 0xABCDEF01, 576, 0, 8000) + b"\x00" * 24
            (d / "a.bin").write_bytes(hdr1 + b"x" * 100)
            (d / "b.bin").write_bytes(hdr2 + b"y" * 200)
            (d / ".tmp").write_bytes(b"ignore")
            res = memory_breakdown.scan_conv_cache_dir(d, now=100.0)
            self.assertEqual(res["file_count"], 2)
            self.assertEqual(res["used_bytes"], len(hdr1) + 100 + len(hdr2) + 200)
            self.assertEqual(len(res["groups"]), 1)
            self.assertEqual(res["groups"][0]["binds"], "00000000abcdef01")
            self.assertEqual(res["groups"][0]["tokens"], 20000)
            self.assertEqual(res["groups"][0]["row_bytes"], 576)

    def test_profile_summary_and_secret_redaction(self):
        cfg = {
            "display_name": "Swift Fast",
            "arch": "qwen4exp",
            "args": ["--kv", "nvfp4", "--kv-block-cache", "--ple-direct", "--vram-reserve-mib", "768", "--threads", "6"],
            "env": {
                "STRATA_POLY_CUDA_MOE_Q3_OPT": "1",
                "STRATA_RAM_KEEP_GIB": "4",
                "STRATA_API_KEY": "should-never-appear",
            },
        }
        p = memory_breakdown.profile_summary(cfg)
        self.assertEqual(p["kv_format"], "nvfp4")
        self.assertEqual(p["kv_block_cache"], "on")
        self.assertEqual(p["ple_mode"], "direct")
        self.assertNotIn("advisories", p)
        flag_names = {f["name"] for f in p["env_flags"]}
        self.assertIn("STRATA_POLY_CUDA_MOE_Q3_OPT", flag_names)
        self.assertNotIn("STRATA_API_KEY", flag_names)

    def test_build_breakdown_exact_engine_mem_fields(self):
        bd = memory_breakdown.build_breakdown(
            engine_info={
                "expert_slots": 6680,
                "experts": 10496,
                "mem_experts_bytes": 7 * GIB,
                "mem_kv_bytes": 1 * GIB,
                "mem_vpool_bytes": 256 * MIB,
                "mem_stage_bytes": 256 * MIB,
                "mem_carry_bytes": 0,
                "mem_prompt_bytes": 256 * MIB,
                "mem_work_bytes": 128 * MIB,
                "mem_agg_bytes": 0,
                "mem_dmtp_bytes": 128 * MIB,
                "mem_screen_bytes": 0,
            },
            hardware={"gpu_mem_used": 11 * GIB, "gpu_mem_total": 12 * GIB},
        )
        v = bd["vram"]
        self.assertTrue(v["exact_engine_breakdown"])
        self.assertEqual(v["expert_cache_bytes"], 7 * GIB)
        self.assertEqual(v["kv_mapped_bytes"], 1 * GIB)
        self.assertEqual(v["draft_bytes"], 128 * MIB)
        self.assertEqual(v["scratch_buffers_bytes"], 640 * MIB)
        self.assertEqual(bd["experts"]["offloaded"], 10496 - 6680)
        self.assertGreater(v["residual_vram_bytes"], 0)

    def test_build_breakdown_exact_engine_ram_fields(self):
        fake_engine = SimpleNamespace(proc=SimpleNamespace(pid=333))
        with mock.patch.object(memory_breakdown, "process_rss_bytes", return_value=10 * GIB):
            bd = memory_breakdown.build_breakdown(
                engine_info={
                    "mem_ram_experts_bytes": 6 * GIB,
                    "mem_ram_pinned_bytes": 1 * GIB,
                    "mem_ram_cold_lut_bytes": 0,
                    "mem_ram_row_ring_bytes": 256 * MIB,
                    "mem_ram_pool_bytes": 4 * GIB,
                },
                hardware={"ram_used": 20 * GIB, "ram_total": 48 * GIB},
                engine_obj=fake_engine,
            )
        r = bd["ram"]
        self.assertTrue(r["exact_engine_ram"])
        self.assertTrue(r["ram_mirror_covers_experts"])
        self.assertEqual(r["ram_experts_bytes"], 6 * GIB)
        self.assertEqual(r["ram_pinned_bytes"], 1 * GIB)
        self.assertEqual(r["ram_row_ring_bytes"], 256 * MIB)
        # When mirror_blocks_ (ram_pinned_bytes) is active, it already holds offloaded experts: never double-count.
        self.assertEqual(r["ram_other_engine_bytes"], 10 * GIB - 1 * GIB - 256 * MIB)

    def test_build_breakdown_dev_allocs_and_ple_zero(self):
        bd = memory_breakdown.build_breakdown(
            engine_info={
                "ple_direct": 0,
                "mem_experts_bytes": 7 * GIB,
                "mem_kv_bytes": 64 * MIB,
                "mem_stage_bytes": 128 * MIB,
                "mem_dmtp_bytes": 64 * MIB,
                "mem_screen_bytes": 32 * MIB,
                "mem_dev_alloc_bytes": 3 * GIB,
                "mem_subsys_vram_bytes": 128 * MIB,
            },
            hardware={"gpu_mem_used": 11 * GIB, "gpu_mem_total": 12 * GIB},
            cfg={"args": ["--ple-gguf", "ple.gguf", "--ple-direct"]},
        )
        v = bd["vram"]
        self.assertEqual(v["dense_weights_bytes"], 3 * GIB - 96 * MIB)
        self.assertEqual(v["subsys_vram_bytes"], 128 * MIB)
        self.assertEqual(v["residual_vram_bytes"], 11 * GIB - (7 * GIB + 64 * MIB + 128 * MIB + 3 * GIB + 128 * MIB))
        self.assertEqual(bd["ram"]["ple_mode"], "mmap")

    def test_parse_engine_log_facts_head_fallback_on_large_log(self):
        with tempfile.TemporaryDirectory() as tmp:
            log = Path(tmp) / "big.log"
            head = (
                "strata-poly: loaded in 10.3 s; 6680 of 10496 routed experts in VRAM (7.3 GiB), 6 CPU threads\n"
                "strata-poly: conversation disk cache: ready (C:\\cache, quota=4096 MiB, floor=3072 MiB, indexed=2)\n"
            )
            log.write_text(head + ("x" * 100000) + "\n", encoding="utf-8")
            facts = memory_breakdown.parse_engine_log_facts(log, now=200.0)
            self.assertEqual(facts["experts_total"], 10496)
            self.assertEqual(facts["conv_cache_quota_mib"], 4096)

    def test_itl_ring_and_csv_export(self):
        ring = memory_breakdown.ItlRing(maxlen=100)
        self.assertEqual(ring.snapshot()["count"], 0)
        self.assertIsNone(ring.snapshot()["p50_ms"])
        for x in [10.0, 12.0, 14.0, 20.0, 50.0]:
            ring.observe_ms(x)
        ring.observe_ms(-5.0)
        ring.observe_ms(999999.0)
        snap = ring.snapshot()
        self.assertEqual(snap["count"], 5)
        self.assertEqual(snap["min_ms"], 10.0)
        self.assertEqual(snap["p50_ms"], 14.0)
        self.assertEqual(snap["max_ms"], 50.0)
        csv_text = memory_breakdown.format_requests_csv([{"id": "r1", "prompt_tokens": 100, "output_tokens": 50}])
        self.assertIn("prompt_tokens", csv_text)
        self.assertIn("r1", csv_text)

    def test_build_breakdown_mtp_host_kv_ple_and_apps_vram(self):
        orig_rss = memory_breakdown.process_rss_bytes
        orig_vram = memory_breakdown.engine_process_vram_bytes
        memory_breakdown.process_rss_bytes = lambda _p: 8 * GIB
        memory_breakdown.engine_process_vram_bytes = lambda _pid: 10 * GIB
        try:
            bd = memory_breakdown.build_breakdown(
                engine_info={
                    "mem_experts_bytes": 7 * GIB,
                    "mem_kv_bytes": 64 * MIB,
                    "mem_stage_bytes": 128 * MIB,
                    "mem_dev_alloc_bytes": 2 * GIB + 512 * MIB,
                    "mem_mtp_dense_bytes": 512 * MIB,
                    "mem_ram_experts_bytes": 4 * GIB,
                    "mem_ram_pinned_bytes": 5 * GIB,
                    "mem_ram_row_ring_bytes": 64 * MIB,
                    "mem_ram_host_kv_bytes": 256 * MIB,
                    "mem_ram_ple_mapped_bytes": 10 * GIB,
                },
                hardware={"gpu_mem_used": 11 * GIB + 512 * MIB, "gpu_mem_total": 12 * GIB, "ram_used": 20 * GIB, "ram_total": 48 * GIB},
                engine_obj=type("E", (), {"proc": type("P", (), {"pid": 1234})(), "log_path": None})(),
            )
            self.assertEqual(bd["vram"]["mtp_dense_bytes"], 512 * MIB)
            self.assertEqual(bd["vram"]["dense_weights_bytes"], 2 * GIB)
            self.assertEqual(bd["vram"]["other_apps_vram_bytes"], GIB + 512 * MIB)
            self.assertEqual(bd["vram"]["cuda_overhead_bytes"], 10 * GIB - (7 * GIB + 64 * MIB + 128 * MIB + 2 * GIB + 512 * MIB))
            self.assertEqual(bd["ram"]["ram_host_kv_bytes"], 256 * MIB)
            self.assertEqual(bd["ram"]["ram_ple_mapped_bytes"], 10 * GIB)
            # Host KV is subtracted from ram_other_engine_bytes so it is not double-counted
            self.assertEqual(bd["ram"]["ram_other_engine_bytes"], 8 * GIB - (5 * GIB + 64 * MIB + 256 * MIB))
        finally:
            memory_breakdown.process_rss_bytes = orig_rss
            memory_breakdown.engine_process_vram_bytes = orig_vram

    def test_engine_io_snapshot_and_standby_cache(self):
        class _FakeIO:
            def __init__(self, rb, wb, rc=0, wc=0):
                self.read_bytes = rb
                self.write_bytes = wb
                self.read_count = rc
                self.write_count = wc

        class _FakeProcObj:
            def __init__(self, pid):
                self.pid = pid

        import sys
        import types
        fake_psutil = types.SimpleNamespace(
            Process=lambda _pid: types.SimpleNamespace(io_counters=lambda: _FakeIO(self._rb, self._wb, self._rc, self._wc))
        )
        orig_psutil = sys.modules.get("psutil")
        sys.modules["psutil"] = fake_psutil
        memory_breakdown.reset_io_session()
        try:
            self._rb, self._wb, self._rc, self._wc = 100 * MIB, 10 * MIB, 100, 10
            s1 = memory_breakdown.engine_io_snapshot(_FakeProcObj(99991), now=100.0)
            self.assertEqual(s1["read_bytes_total"], 100 * MIB)
            self.assertEqual(s1["startup_read_bytes"], 100 * MIB)
            self.assertEqual(s1["runtime_read_bytes"], 0)
            self.assertIsNone(s1["read_bytes_per_s"])
            self._rb, self._wb, self._rc, self._wc = 110 * MIB, 12 * MIB, 356, 12
            s2 = memory_breakdown.engine_io_snapshot(_FakeProcObj(99991), now=102.0)
            self.assertEqual(s2["startup_read_bytes"], 100 * MIB)
            self.assertEqual(s2["runtime_read_bytes"], 10 * MIB)
            self.assertEqual(s2["runtime_write_bytes"], 2 * MIB)
            self.assertEqual(s2["read_bytes_per_s"], 5 * MIB)
            self.assertEqual(s2["peak_read_bytes_per_s"], 5 * MIB)
            self.assertEqual(s2["write_bytes_per_s"], 1 * MIB)
            self.assertEqual(s2["read_iops"], 128.0)
            self.assertEqual(s2["avg_read_kb"], 40.0)
            # Engine restart (new PID) starts a fresh blank-slate session.
            self._rb, self._wb, self._rc, self._wc = 20 * MIB, 1 * MIB, 50, 2
            s3 = memory_breakdown.engine_io_snapshot(_FakeProcObj(99992), now=105.0)
            self.assertEqual(s3["read_bytes_total"], 20 * MIB)
            self.assertEqual(s3["startup_read_bytes"], 20 * MIB)
            self.assertEqual(s3["runtime_read_bytes"], 0)
            self.assertEqual(s3["write_bytes_total"], 1 * MIB)
            self.assertIsNone(s3["read_bytes_per_s"])
            self.assertIsNone(s3["peak_read_bytes_per_s"])
            self.assertIsNone(s3["peak_write_bytes_per_s"])
        finally:
            memory_breakdown.reset_io_session()
            if orig_psutil is None:
                sys.modules.pop("psutil", None)
            else:
                sys.modules["psutil"] = orig_psutil

    @unittest.skipIf(NODE is None, "node not installed")
    def test_ui_placement_matrix_and_dense_hiding(self):
        app_js = (WEB / "app.js").read_text(encoding="utf-8")
        src = "\n".join([
            function_source(app_js, "fmtBytes"),
            function_source(app_js, "renderPlacementMatrix"),
        ])
        script = f"""
const els = {{}};
const $ = (id) => (els[id] ||= {{ hidden: false, textContent: "", innerHTML: "" }});
const fmt = (n, d = 0) => Number(n).toFixed(d);
const gb = (b, d = 1) => (b / 1073741824).toFixed(d);
const lastMetrics = {{ conversation_cache: {{ enabled: true, evictions: 3 }} }};
{src}
renderPlacementMatrix({{
  io: {{ startup_read_bytes: 15 * 1073741824, runtime_read_bytes: 512 * 1048576, runtime_write_bytes: 2 * 1048576, read_bytes_per_s: 5 * 1048576, peak_read_bytes_per_s: 20 * 1048576, read_iops: 12.5 }},
  vision_io: {{ read_bytes_total: 586 * 1048576 }},
}}, {{ host_kv_block_cache: {{ calls: 120, missed: 4, bypassed: 2 }}, ple_table: {{ rows_asked: 100, row_cache_hits: 90, ssd_reads: 10, ssd_read_bytes: 16 * 1048576 }} }});
const full = els["mem-matrix"].innerHTML;
lastMetrics.conversation_cache.enabled = false;
renderPlacementMatrix({{}}, {{}});
console.log(JSON.stringify({{ full, empty: els["mem-matrix"].innerHTML, emptyHidden: els["mem-matrix"].hidden }}));
"""
        out = subprocess.check_output([NODE], input=script, text=True)
        data = json.loads(out)
        for token in ("Startup load read", "Runtime reads (post-load)", "Runtime writes", "Vision (mmproj) read", "PLE direct reads", "Conv cache RAM evictions", "Host KV misses / bypass"):
            self.assertIn(token, data["full"])
        self.assertIn("90.0% hit", data["full"])
        self.assertIn("4 miss", data["full"])
        self.assertTrue(data["emptyHidden"])
        self.assertEqual(data["empty"], "")

    @unittest.skipIf(NODE is None, "node not installed")
    def test_ui_phase4_profile_and_whisker(self):
        app_js = (WEB / "app.js").read_text(encoding="utf-8")
        src = "\n".join([
            function_source(app_js, "fmtBytes"),
            function_source(app_js, "renderProfile"),
            function_source(app_js, "parsePromHistogram"),
            function_source(app_js, "renderWhiskerChart"),
        ])
        script = f"""
const els = {{}};
const $ = (id) => (els[id] ||= {{ hidden: false, textContent: "", innerHTML: "", dataset: {{}} }});
const fmt = (n, d = 0) => Number(n).toFixed(d);
const gb = (b, d = 1) => (b / 1073741824).toFixed(d);
const facts = (el, rows) => {{ el.innerHTML = rows.filter((r) => r[1] != null).map((r) => r.join(":")).join("|"); }};
let lastPromText = 'vllm:time_to_first_token_seconds_bucket{{le="0.5"}} 5\\nvllm:time_to_first_token_seconds_bucket{{le="1.0"}} 10\\nvllm:time_to_first_token_seconds_sum 4.0\\nvllm:time_to_first_token_seconds_count 10';
let lastItl = {{ count: 20, p50_ms: 12.5, p95_ms: 18.0, p99_ms: 25.0, max_ms: 30.0 }};
{src}
const profile = {{ display_name: "Swift Fast", kv_format: "nvfp4", ple_mode: "mmap", batch: 1, env_flags: [{{ name: "STRATA_TEST", value: "1" }}] }};
renderProfile(profile);
renderWhiskerChart();
console.log(JSON.stringify({{
  prof: els["profile-table-wrap"].innerHTML,
  chips: els["facts-profile"].innerHTML,
  kpis: els["ops-kpis"].innerHTML,
  whisker: els["ops-whisker"].innerHTML,
}}));
"""
        out = subprocess.check_output([NODE], input=script, text=True)
        data = json.loads(out)
        self.assertIn("STRATA_TEST", data["prof"])
        self.assertIn("mmap", data["chips"])
        self.assertIn("ITL p50", data["kpis"])
        self.assertIn("ITL (true)", data["whisker"])

    @unittest.skipIf(NODE is None, "node not installed")
    def test_ui_helpers_prom_histogram_and_scalar(self):
        app_js = (WEB / "app.js").read_text(encoding="utf-8")
        src = "\n".join([
            function_source(app_js, "parsePromHistogram"),
            function_source(app_js, "parsePromScalar"),
        ])
        prom = "\n".join([
            "# HELP vllm:time_to_first_token_seconds Time to first token.",
            'vllm:time_to_first_token_seconds_bucket{model_name="m",le="0.1"} 2',
            'vllm:time_to_first_token_seconds_bucket{model_name="m",le="0.5"} 8',
            'vllm:time_to_first_token_seconds_bucket{model_name="m",le="1.0"} 10',
            'vllm:time_to_first_token_seconds_bucket{model_name="m",le="+Inf"} 10',
            'vllm:time_to_first_token_seconds_sum{model_name="m"} 3.5',
            'vllm:time_to_first_token_seconds_count{model_name="m"} 10',
            'vllm:spec_decode_num_draft_tokens_total{model_name="m"} 200',
            'vllm:spec_decode_num_accepted_tokens_total{model_name="m"} 140',
        ])
        script = f"""
{src}
const text = {json.dumps(prom)};
console.log(JSON.stringify({{
  hist: parsePromHistogram(text, "vllm:time_to_first_token_seconds"),
  empty: parsePromHistogram("", "vllm:time_to_first_token_seconds"),
  off: parsePromScalar(text, "vllm:spec_decode_num_draft_tokens_total"),
  acc: parsePromScalar(text, "vllm:spec_decode_num_accepted_tokens_total"),
}}));
"""
        out = subprocess.check_output([NODE], input=script, text=True)
        data = json.loads(out)
        self.assertEqual(data["hist"]["count"], 10)
        self.assertAlmostEqual(data["hist"]["mean"], 0.35, places=3)
        self.assertAlmostEqual(data["hist"]["p50"], 0.3, places=3)
        self.assertAlmostEqual(data["hist"]["p95"], 0.875, places=3)
        self.assertIsNone(data["empty"])
        self.assertEqual(data["off"], 200)
        self.assertEqual(data["acc"], 140)


if __name__ == "__main__":
    unittest.main()
