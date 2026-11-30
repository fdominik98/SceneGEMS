---
sidebar_position: 16
title: Typical workflow
---

# Typical workflow

A recommended end-to-end flow for exploring a maritime scenario:

1. **Select the cluster**: choose the active cluster in the left pane; the workbench runs its jobs there and talks to its control node's gateway
2. **Check the domain**: Open Domain Configuration in the Cluster group; review or edit the COLREGS constants, vessel types and obstacle types of the cluster and save them (every run on the cluster uses them)
3. **Explore the design space** (optional): Open Design Space Exploration, load the control node's default specification, enter a scope such as `TS = 2, StaticObstacle = 0` and click Explore. Every FEC found is a complete `.problem` text. Skip this step to start from a FEC of the control node's catalog or one you write.
4. **Generate a scene**: click Next: Scene Generation to take a found FEC, or open Scene Generation, search the control node's FECs (functional equivalence classes), load one into the editor (or write or load a `.problem` spec), click Generate scene. The run is saved as an entry of Campaign History.
5. **Plan trajectories**: click Next: Trajectory Generation (the scene becomes the page's input), choose the generator and click Generate trajectories
6. **Simulate**: click Next: Simulation (the trajectories become the simulation page's input), set up the vessels and click Run on the cluster. A setup with a real vessel or Mission Planner is an attended run: wait for **Ready to start**, then click Start
7. **Connections** (runs with a real vessel, ArduPilot SITL or Gazebo): set the reference area, and for a real vessel the MQTT broker its agent is on; the control node's broker is the default
8. **Monitor & analyze**: Use the playback bar and the rule timeline under the canvas, the Layers menu on the canvas, and the monitoring panel's Live data and Charts tabs
9. **Come back to any output**: Campaign History lists every run; Open in workbench shows an output on its page, and any page can take a history output as its input
10. **Review and export**: Open the entry in Campaign History for its tasks and monitor results, export it as a ZIP archive, export frames as JSON, CSV or GeoJSON, or capture screenshots for reports

For batch evaluation, select several FECs in the list of Scene Generation: they run as one entry with a scene task per FEC, and valid results export as a ZIP archive. For campaign runs that come up again and again, a campaign can explore the design space itself and run the later steps on every FEC it finds. Start the campaign wizard from one of the control node's [campaign presets](./campaign-wizard.md#presets).
