"""HTTP API and static frontend for EdgeForge."""
import csv
import io
import json
import os
import shutil

from werkzeug.exceptions import HTTPException, RequestEntityTooLarge
from flask import Flask, Response, jsonify, request, send_from_directory

from . import projects
from . import scenario as sc
from .engine import Engine
from .store import Store
from .targets import Runner

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BAD_START = ("crash", "timeout", "invalid_result")


def create_app(data_dir=None):
    data_dir = data_dir or os.environ.get("EDGEFORGE_DATA") or os.path.join(ROOT, "edgeforge_data")
    projects_root = os.path.join(data_dir, "projects")
    os.makedirs(projects_root, exist_ok=True)
    static_dir = os.path.join(ROOT, "static")

    app = Flask(__name__, static_folder=static_dir, static_url_path="")
    app.config["MAX_CONTENT_LENGTH"] = projects.MAX_ZIP_BYTES + 1024 * 1024
    store = Store(os.path.join(data_dir, "edgeforge.db"))
    runner = Runner(store, timeout=float(os.environ.get("EDGEFORGE_TIMEOUT", "10")))
    engine = Engine(store, runner)

    @app.errorhandler(ValueError)
    def _bad_value(err):
        return jsonify({"error": str(err)}), 400

    @app.errorhandler(RequestEntityTooLarge)
    def _too_big(err):
        return jsonify({"error": "that zip is too large. Use \"Link a folder\" on the Projects tab instead: EdgeForge then runs your project where it already is, with no size limit."}), 413

    @app.errorhandler(Exception)
    def _unexpected(err):
        if isinstance(err, HTTPException):
            return jsonify({"error": err.description}), err.code
        app.logger.exception("unhandled error")
        return jsonify({"error": f"server error: {err}. Check the terminal running EdgeForge for details."}), 500

    @app.errorhandler(KeyError)
    def _missing(err):
        return jsonify({"error": f"missing field: {err}"}), 400

    def warning_for(target):
        if str(target).startswith("project:"):
            try:
                project = store.get_project(int(str(target).split(":", 1)[1]))
            except ValueError:
                project = None
            if project and projects.adapter_is_template(project["path"]):
                return projects.TEMPLATE_WARNING
        return None

    def body():
        return request.get_json(silent=True) or {}

    def remove_project(pid):
        runner.drop(pid)
        project = store.get_project(pid)
        store.delete_project(pid)
        if project:
            projects.remove_folder(project["folder"])

    @app.get("/")
    def index():
        return send_from_directory(static_dir, "index.html")

    @app.get("/api/meta")
    def meta():
        return jsonify({
            "params": sc.PARAMS,
            "numeric": sc.NUMERIC,
            "targets": runner.targets(),
        })

    # ---------------------------------------------------------- projects
    @app.get("/api/projects")
    def list_projects():
        return jsonify([{"id": p["id"], "name": p["name"], "label": p["label"], "created_at": p["created_at"],
                         "linked": not p["folder"]} for p in store.list_projects()])

    @app.post("/api/projects")
    def upload_project():
        f = request.files.get("file")
        link_path = (request.form.get("path") or "").strip()
        if f is None and not link_path:
            raise ValueError("choose a .zip file to upload, or enter a folder path to link")
        if link_path:
            folder, entry = projects.link(link_path)
            default_name = os.path.basename(os.path.abspath(entry)) or "project"
        else:
            default_name = os.path.splitext(f.filename or "project")[0]
        name = (request.form.get("name") or "").strip() or default_name
        label = (request.form.get("label") or "").strip() or "v1"
        if not link_path:
            folder, entry = projects.unpack(f, projects_root)
        pid = store.add_project(name, label, entry, folder)
        try:
            check = runner.run(f"project:{pid}", sc.nominal())
        except ValueError as exc:
            remove_project(pid)
            raise ValueError(str(exc))
        if check["cause"] in BAD_START:
            remove_project(pid)
            raise ValueError(f"the project started but its first check failed ({check['cause']}): {check['note'] or ''}".strip())
        return jsonify({"id": pid, "name": name, "label": label, "check": check,
                        "warning": warning_for(f"project:{pid}")})

    @app.delete("/api/projects/<int:pid>")
    def delete_project(pid):
        if not store.get_project(pid):
            return jsonify({"error": "project not found"}), 404
        remove_project(pid)
        return jsonify({"deleted": pid})

    @app.get("/api/template")
    def template():
        return Response(
            projects.TEMPLATE, mimetype="text/x-python",
            headers={"Content-Disposition": "attachment; filename=edgeforge_test.py"},
        )

    # ---------------------------------------------------------- campaigns and runs
    @app.post("/api/campaigns")
    def campaigns():
        b = body()
        run = engine.run_campaign(
            name=b.get("name"), target=b["target"], budget=b.get("budget", 300),
            strategy=b.get("strategy", "adaptive"), seed=b.get("seed", 1),
        )
        run["warning"] = warning_for(b["target"])
        return jsonify(run)

    @app.get("/api/runs")
    def list_runs():
        return jsonify(store.list_runs())

    @app.get("/api/runs/<int:run_id>")
    def get_run(run_id):
        run = engine.get_run(run_id)
        if not run:
            return jsonify({"error": "run not found"}), 404
        run["warning"] = warning_for(run.get("target"))
        return jsonify(run)

    @app.delete("/api/runs/<int:run_id>")
    def delete_run(run_id):
        if not store.get_run(run_id):
            return jsonify({"error": "run not found"}), 404
        store.delete_run(run_id)
        return jsonify({"deleted": run_id})

    @app.get("/api/runs/<int:run_id>/export")
    def export_run(run_id):
        run = engine.get_run(run_id)
        if not run:
            return jsonify({"error": "run not found"}), 404
        fails = engine.failures(run_id)
        if request.args.get("format") == "json":
            payload = {"run": run, "clusters": engine.clusters(run_id), "failures": fails}
            return Response(json.dumps(payload, indent=2, default=str), mimetype="application/json",
                            headers={"Content-Disposition": f"attachment; filename=edgeforge_run_{run_id}.json"})
        def safe(v):  # stop spreadsheet apps from running formulas found in project messages
            v = "" if v is None else str(v)
            return "'" + v if v[:1] in ("=", "+", "-", "@") else v
        keys = list(sc.PARAMS)
        buf = io.StringIO()
        w = csv.writer(buf)
        w.writerow(["scenario_id", "cause", "latency_ms", "dropped", "conditions", "note"] + keys)
        for f in fails:
            w.writerow([f["scenario_id"], safe(f["cause"]), f["latency_ms"], f["dropped"],
                        safe("; ".join(f["conditions"])), safe(f["note"])] + [f["scenario"].get(k) for k in keys])
        return Response(buf.getvalue(), mimetype="text/csv",
                        headers={"Content-Disposition": f"attachment; filename=edgeforge_run_{run_id}.csv"})

    @app.get("/api/sample")
    def sample():
        return send_from_directory(ROOT, "sample_project.zip", as_attachment=True)

    @app.get("/api/runs/<int:run_id>/failures")
    def failures(run_id):
        return jsonify(engine.failures(run_id))

    @app.get("/api/runs/<int:run_id>/clusters")
    def clusters(run_id):
        return jsonify(engine.clusters(run_id))

    @app.get("/api/runs/<int:run_id>/insights")
    def insights(run_id):
        return jsonify(engine.insights(run_id))

    @app.get("/api/runs/<int:run_id>/riskmap")
    def riskmap(run_id):
        return jsonify(engine.risk_map(
            run_id,
            request.args.get("x", "visibility"),
            request.args.get("y", "network_delay_ms"),
            int(request.args.get("bins", 8)),
        ))

    @app.post("/api/replay")
    def replay():
        b = body()
        target = runner.validate_key(b["target"])
        scen = sc.normalize(b.get("scenario") or {})
        res = runner.run(target, scen, trace=target.startswith("builtin:"))
        res["scenario"] = scen
        res["target"] = target
        res["version"] = runner.version_label(target)
        return jsonify(res)

    # ---------------------------------------------------------- regression suite
    @app.get("/api/suite")
    def suite():
        return jsonify(engine.suite())

    @app.post("/api/suite")
    def suite_add():
        b = body()
        if "run_id" in b:
            return jsonify(engine.add_run_failures(int(b["run_id"])))
        label = runner.version_label(runner.validate_key(b["target"])) if b.get("target") else b.get("version", "")
        return jsonify(engine.add_scenario(b["scenario"], label, b.get("cause"), b.get("note", "")))

    @app.delete("/api/suite/<int:item_id>")
    def suite_delete(item_id):
        return jsonify(engine.delete_suite_item(item_id))

    @app.post("/api/suite/check")
    def suite_check():
        return jsonify(engine.check(body()["target"]))

    @app.post("/api/compare")
    def compare():
        b = body()
        return jsonify(engine.compare(b["a"], b["b"]))

    @app.get("/api/suite/export")
    def export():
        return Response(
            engine.export_pytest(),
            mimetype="text/x-python",
            headers={"Content-Disposition": "attachment; filename=test_edgeforge_regression.py"},
        )

    @app.get("/api/performance")
    def performance():
        return jsonify(engine.performance())

    return app
