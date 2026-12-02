"""Start EdgeForge:  py run.py   then open http://127.0.0.1:5000"""
import os

from edgeforge.api import create_app

app = create_app()

if __name__ == "__main__":
    port = int(os.environ.get("PORT", "5000"))
    print(f"EdgeForge running at http://127.0.0.1:{port}")
    app.run(host="127.0.0.1", port=port, debug=False)
