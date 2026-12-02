import json

import pytest

from edgeforge.api import create_app


@pytest.fixture()
def client(tmp_path):
    return create_app(data_dir=str(tmp_path)).test_client()


def _run(client):
    r = client.post("/api/campaigns", json={"name": "t", "target": "builtin:v1.0", "budget": 40, "seed": 3})
    assert r.status_code == 200
    return r.get_json()["id"]


def test_export_csv_and_json(client):
    rid = _run(client)
    csv_resp = client.get(f"/api/runs/{rid}/export?format=csv")
    assert csv_resp.status_code == 200 and csv_resp.mimetype == "text/csv"
    assert csv_resp.get_data(as_text=True).startswith("scenario_id,cause,latency_ms")
    js = client.get(f"/api/runs/{rid}/export?format=json").get_json()
    assert js["run"]["id"] == rid and "failures" in js and "clusters" in js


def test_export_missing_run(client):
    assert client.get("/api/runs/999/export").status_code == 404


def test_delete_run(client):
    rid = _run(client)
    assert client.delete(f"/api/runs/{rid}").status_code == 200
    assert client.get(f"/api/runs/{rid}").status_code == 404
    assert client.delete(f"/api/runs/{rid}").status_code == 404


def test_sample_download(client):
    r = client.get("/api/sample")
    assert r.status_code == 200 and r.data[:2] == b"PK"


def test_oversized_upload_returns_json(tmp_path, monkeypatch):
    from edgeforge import projects
    monkeypatch.setattr(projects, "MAX_ZIP_BYTES", 10)
    c = create_app(data_dir=str(tmp_path)).test_client()
    import io
    r = c.post("/api/projects", data={"file": (io.BytesIO(b"x" * 5_000_000), "big.zip")}, content_type="multipart/form-data")
    assert r.status_code in (400, 413) and "error" in r.get_json()


def test_link_folder_runs_in_place_and_survives_delete(tmp_path):
    proj = tmp_path / "myproj"
    proj.mkdir()
    (proj / "edgeforge_test.py").write_text("def run(s):\n    return {'failed': s['ego_speed'] > 25, 'cause': 'too_fast'}\n")
    c = create_app(data_dir=str(tmp_path / "data")).test_client()
    r = c.post("/api/projects", data={"path": str(proj), "label": "v1"})
    assert r.status_code == 200, r.get_json()
    pid = r.get_json()["id"]
    assert c.get("/api/projects").get_json()[0]["linked"] is True
    assert c.delete(f"/api/projects/{pid}").status_code == 200
    assert (proj / "edgeforge_test.py").exists()


def test_link_folder_errors(tmp_path):
    c = create_app(data_dir=str(tmp_path)).test_client()
    assert "not found" in c.post("/api/projects", data={"path": str(tmp_path / "nope")}).get_json()["error"]
    (tmp_path / "empty").mkdir()
    assert "edgeforge_test.py" in c.post("/api/projects", data={"path": str(tmp_path / "empty")}).get_json()["error"]


def test_unedited_template_adapter_is_flagged(tmp_path):
    from edgeforge import projects
    proj = tmp_path / "p"
    proj.mkdir()
    (proj / "edgeforge_test.py").write_text(projects.TEMPLATE)
    c = create_app(data_dir=str(tmp_path / "d")).test_client()
    r = c.post("/api/projects", data={"path": str(proj)}).get_json()
    assert "unedited template" in r["warning"]
    run = c.post("/api/campaigns", json={"target": f"project:{r['id']}", "budget": 20}).get_json()
    assert run["failures"] == 0 and "unedited template" in run["warning"]
