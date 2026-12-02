Sample EdgeForge project

Files:
  controller.py       the code under test (a small braking controller)
  edgeforge_test.py   the adapter EdgeForge calls for every scenario

To try it:
  1. Zip the two .py files so that they sit at the top level of the zip
     (sample_project.zip already has this layout).
  2. In EdgeForge, open the Projects tab, choose the zip, and upload it.
  3. On the Dashboard, choose the uploaded project and run a campaign.

Expected result: failures with cause "no_brake" when network delay is high.
