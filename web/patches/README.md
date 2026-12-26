# Changes to MitCad's own files

MitCad's files in this fork stay exactly as MitCad ships them, so its releases merge without conflicts.
What MyCAD changes in them is a patch here, put on the sources only while the server is built.

- `*.patch`: optional speed-ups. `sync/patches.sh` applies each one that fits. The nightly update leaves out one that
  no longer fits (or does not build), goes on without it and sends an alert. Nothing here may be needed for correct results.
- `tests/*.patch`: tests for them, applied by hand.

Offer a patch to MitCad as an issue with the diff, and delete it here once a release has it.
Never commit a change outside `web/`: that is what makes a nightly update stop.
