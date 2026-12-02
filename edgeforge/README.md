# EdgeForge

Test your software under many virtual conditions before you deploy it.

You upload your project as a zip file. EdgeForge runs your code under thousands of generated
conditions (network delay, sensor failure, GPS loss, high CPU load, noisy input, and so on),
records every failure, groups the failures by cause, and lets you replay each one exactly.
Failures you want fixed go into a regression suite, which you re-run after every change.

## What's new in v3

- **New layout**: sidebar navigation with live counts, light and dark themes (follows your system, switch with the button), and the open tab is kept in the URL.
- **Campaigns**: quick/standard/deep presets, elapsed timer, pass-rate change versus your previous run of the same software, and a failures-by-cause bar.
- **Pass-rate chart**: hover for run details, click a point to open that run.
- **Failures**: filter by cause or free text, sort by any column.
- **Risk map**: toggle scenario counts; cells with fewer than 3 scenarios are faded.
- **Replay and what-if**: step buttons, speed control, keyboard shortcuts, and sliders for every condition that re-run the scenario so you can see which change makes it pass or fail. Copy the scenario as JSON or add it to the regression suite straight from here.
- **Regression**: search the suite, and "Check all versions" for a side-by-side pass-rate table.
- **Runs**: export any run as CSV or JSON, or delete it.
- **Upload**: drag and drop a zip, or load the sample project in one click.

## Setup (Windows)

Requires Python 3.9 or newer, installed from python.org.

```powershell
cd path\to\edgeforge
py -m venv .venv
.venv\Scripts\activate
py -m pip install -r requirements.txt
py run.py
```

Open http://127.0.0.1:5000 in your browser. Keep the terminal open while you use it.

Run the tests with `py -m pytest tests`.

## Testing your project

### 1. Add the adapter to your project

EdgeForge does not know how your code works, so you describe that in one file,
`edgeforge_test.py`, placed at the top level of your project. Download the template from the
Projects tab. It has a `run(scenario)` function:

```python
def run(scenario):
    # Set up your software using scenario["network_delay_ms"], scenario["sensor_failure"], etc.
    # Run it, observe what happens, then return:
    return {"failed": True, "cause": "track_lost", "details": {"...": "..."}}
```

- `failed` (required): `True` if your software behaved wrongly.
- `cause` (recommended): a short label such as `track_lost`. Failures with the same label are grouped.
- `details` (optional): any data you want to see in the Replay tab.

If `run()` raises an exception, a crash, or does not return within the time limit, EdgeForge
records that as a failure too.

Your adapter receives these conditions: `visibility`, `network_delay_ms`, `packet_loss`,
`sensor_failure`, `gps_loss`, `ped_speed`, `ped_distance`, `ego_speed`, `cpu_load`, `input_noise`,
and a `seed` for repeatable randomness. Apply them to your code however makes sense for it.

### 2. Zip your project, or link its folder

**Big project?** Skip the zip. On the Projects tab, paste the folder path into "Link a folder" and click **Link folder and test**. EdgeForge runs your code where it is (no copy, no size limit), and removing it from EdgeForge never deletes your folder. To test a new version after changing code, link the same folder again with a new version label (this starts a fresh process, so your edits are picked up). Zip uploads are capped at 100 MB; raise that with `EDGEFORGE_MAX_ZIP_MB`.

**Zip route:**

Zip the project folder so that `edgeforge_test.py` is at the top level of the zip (or in one
folder inside the zip). Do not include the `.venv` folder.

### 3. Upload and test

1. Open the **Projects** tab, enter a name and a version label (for example `v2.3`), choose the zip, and click **Upload and test**. EdgeForge runs one check to confirm the adapter works.
2. Open the **Campaigns** tab, choose your project under "Software to test", and run a campaign. Adaptive strategy learns from failures and focuses on the risky conditions.
3. Review **Failures** (grouped causes, with explanations), **Risk map** (failure rate for any two conditions), and **Replay** (replay any failure with the same seed).
4. In **Regression**, add the failures to the suite, fix your code, upload a new version with a new label, and run a check or a comparison. The comparison lists which failures were fixed and which were introduced.
5. Download the pytest file from the Regression tab and save it in your project folder. Running `pytest` there re-tests every saved failure.

### Important notes

- **Your code runs on this computer.** Only upload code you trust. Each project runs in its own
  child process, but it has the same file access as you.
- **Install your project's packages** into the venv that runs EdgeForge (`py -m pip install ...`).
  Imports in your code are resolved from there.
- **Timeout:** each scenario has 10 seconds by default. Change it with `EDGEFORGE_TIMEOUT`.

## Trying it without your own code

- `sample_project.zip` (in this folder) is a small braking controller with a deliberate bug. Upload it from the Projects tab.
- The Campaigns tab also offers built-in demo versions (`Built-in demo · v1.0` and so on), which test a simulated braking controller.

## Files

```
edgeforge/
  run.py                  starts the server
  sample_project.zip      sample project to upload
  requirements.txt
  edgeforge/
    api.py                HTTP API and static files
    engine.py             campaigns, minimisation, clustering, insights, risk map, regression
    targets.py            runs scenarios on built-in demos and on uploaded projects
    worker.py             child process that loads and runs a project's edgeforge_test.py
    projects.py           zip upload, safe extraction, adapter template
    store.py              SQLite database (edgeforge_data/edgeforge.db)
    scenario.py           condition space and learning model
    simulator.py          built-in demo braking controller (three versions)
  static/                 frontend (app.js core, features.js newer features)
  tests/test_core.py      tests
  sample_project/         source of the sample project
```

Uploaded projects and the database are stored in `edgeforge_data/` next to `run.py`.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `5000` | Server port (`set PORT=8080` in Windows) |
| `EDGEFORGE_DATA` | `edgeforge_data` | Folder for the database and uploaded projects |
| `EDGEFORGE_TIMEOUT` | `10` | Seconds allowed per scenario |

## Limits to know about

- The condition list is fixed (see `PARAMS` in `edgeforge/scenario.py`). Your adapter decides what each condition means for your software. If your domain needs different conditions, change `PARAMS` and the template.
- EdgeForge judges each scenario by what your `run()` returns. Its results are only as good as the adapter.
- Scenarios are run one after another. A large budget on a slow project takes a long time.
