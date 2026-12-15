# v1.0.4 persistence patch
- Verify chat metadata via server readback when available.
- Attempt exposed full-chat save after saveMetadata.
- Recheck metadata when it arrives after an empty initial read.
- Report failed persistence and retain in-memory state for export.
- Add two mocked reload regression tests. 38 unit and 26 integration tests passed.
- Live SillyTavern not tested. If verification fails on a greeting-only chat, save a normal exchange, reimport, and check again. Export before refreshing.
Installation: replace the existing essentia-story-architecture extension folder, reload, import the initial state, wait for completion, refresh and verify. Do not restore the full user backup.
