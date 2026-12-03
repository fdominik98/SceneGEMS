"""The pipeline engine: runs the tasks of every unfinished campaign as jobs, in the control node process.

stage_graph.py          the tasks of a FEC (roots, children, planned), the stages and jobs of a task, idempotency keys, priorities, a task's progress
payload_builder.py      each job's payload from the config, the task's input and its parent's results (inline or referenced)
campaign_context.py     a campaign's record, parsed config, stage graph and payload builder
task_machine.py         one job event applied to its task: moves, intents, children, drops, quarantine, the classes of generated FECs
generated_fecs.py       the FECs an edge case generation task found, a class each as the task completes, with found_by (pure)
coverage_controller.py  which root tasks a class starts, which tasks complete, when a FEC closes; backpressure
verdicts.py             verdicts, run records, calibration results, artifact references
retention.py            which artifact references a task keeps once judged, and a trajectory task once its subtree ended
pipeline_queries.py     the engine's queries beyond the store API
pipeline_engine.py      the tick: events, desired and actual states, submissions, restart
engine_leadership.py    one engine per database: the advisory lock the leading engine holds

The module is loaded by the control node when it builds its control plane, not when its package is
imported, so importing the control node stays light.
"""
