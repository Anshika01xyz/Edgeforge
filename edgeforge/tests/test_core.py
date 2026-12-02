"""Tests. Run from the project folder with:  py -m pytest tests"""
import io
import os
import sys
import zipfile

import pytest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
os.environ.setdefault("EDGEFORGE_TIMEOUT", "2")

from edgeforge import projects  # noqa: E402
from edgeforge import scenario as sc  # noqa: E402
from edgeforge.api import create_app  # noqa: E402
from edgeforge.engine import Engine  # noqa: E402
from edgeforge.simulator import VERSIONS, simulate  # noqa: E402
from edgeforge.store import Store  # noqa: E402
from edgeforge.targets import Runner  # noqa: E402


def make_zip(files):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        for name, text in files.items():
            z.writestr(name, text)
    return buf.getvalue()


def sample_zip_bytes():
    with open(os.path.join(ROOT, "sample_project.zip"), "rb") as fh:
        return fh.read()


def upload(client, data, name="upload.zip", label="v1", pname="proj"):
    return client.post(
        "/api/projects",
        data={"name": pname, "label": label, "file": (io.BytesIO(data), name)},
        content_type="multipart/form-data",
    )


def test_builtin_nominal_passes_and_is_deterministic():
    for v in VERSIONS:
        assert simulate(sc.nominal(), v)["failed"] is False
    s = sc.nominal()
    s["network_delay_ms"] = 300
    assert simulate(s, "v1.1") == simulate(s, "v1.1")


def test_engine_campaign_on_builtin(tmp_path):
    store = Store(str(tmp_path / "t.db"))
    eng = Engine(store, Runner(store))
    run = eng.run_campaign("t", "builtin:v1.0", budget=150, seed=3)
    assert run["evaluated"] > 50 and run["failures"] > 0
    assert eng.clusters(run["id"])[0]["explanation"]
    assert len(eng.risk_map(run["id"], "visibility", "network_delay_ms", 6)["cells"]) == 6


def test_uploaded_project_runs_user_code(tmp_path):
    store = Store(str(tmp_path / "t.db"))
    runner = Runner(store, timeout=5)
    folder, entry = projects.unpack(_FS(sample_zip_bytes()), str(tmp_path))
    pid = store.add_project("sample", "v1.0", entry, folder)
    key = f"project:{pid}"
    assert runner.run(key, sc.nominal())["failed"] is False
    slow = sc.nominal()
    slow["network_delay_ms"] = 400
    res = runner.run(key, slow)
    assert res["failed"] and res["cause"] == "no_brake"
    runner.close_all()


class _FS:
    """Minimal stand-in for werkzeug's FileStorage: has read()."""

    def __init__(self, data):
        self._buf = io.BytesIO(data)

    def read(self, n=-1):
        return self._buf.read(n)


def test_crash_timeout_and_exception_are_failures(tmp_path):
    store = Store(str(tmp_path / "t.db"))
    runner = Runner(store, timeout=1.5)
    cases = {
        "crash": "import os\ndef run(s):\n    os._exit(3)\n",
        "hang": "import time\ndef run(s):\n    time.sleep(30)\n",
        "boom": "def run(s):\n    raise RuntimeError('boom')\n",
    }
    keys = {}
    for name, code in cases.items():
        folder = tmp_path / name
        folder.mkdir()
        (folder / "edgeforge_test.py").write_text(code)
        pid = store.add_project(name, "v1", str(folder), str(folder))
        keys[name] = f"project:{pid}"
    assert runner.run(keys["crash"], sc.nominal())["cause"] == "crash"
    assert runner.run(keys["hang"], sc.nominal())["cause"] == "timeout"
    boom = runner.run(keys["boom"], sc.nominal())
    assert boom["cause"] == "exception" and "boom" in boom["note"]
    runner.close_all()


def test_unsafe_zip_and_missing_adapter_are_rejected(tmp_path):
    bad = make_zip({"../escape.py": "x=1", "edgeforge_test.py": "def run(s): return {'failed': False}"})
    with pytest.raises(ValueError, match="unsafe path"):
        projects.unpack(_FS(bad), str(tmp_path))
    with pytest.raises(ValueError, match="not found"):
        projects.unpack(_FS(make_zip({"main.py": "print(1)"})), str(tmp_path))
    assert not os.path.exists(tmp_path / "escape.py")


def test_http_upload_campaign_replay_regression(tmp_path):
    app = create_app(str(tmp_path / "data"))
    c = app.test_client()
    r = upload(c, sample_zip_bytes(), "sample_project.zip", "v1.0", "Braking sample")
    assert r.status_code == 200, r.get_json()
    pid = r.get_json()["id"]
    run = c.post("/api/campaigns", json={"target": f"project:{pid}", "budget": 120, "seed": 7}).get_json()
    assert run["evaluated"] > 0
    clusters = c.get(f"/api/runs/{run['id']}/clusters").get_json()
    rep = c.post("/api/replay", json={"target": f"project:{pid}", "scenario": clusters[0]["representative"]}).get_json()
    assert rep["failed"] is True
    assert c.post("/api/suite", json={"run_id": run["id"]}).get_json()["added"] > 0
    chk = c.post("/api/suite/check", json={"target": f"project:{pid}"}).get_json()
    assert chk["total"] > 0
    cmp_ = c.post("/api/compare", json={"a": "builtin:v1.0", "b": f"project:{pid}"}).get_json()
    assert cmp_["total"] > 0
    assert c.get("/api/suite/export").status_code == 200
    assert c.get("/api/template").status_code == 200
    assert c.delete(f"/api/projects/{pid}").status_code == 200
