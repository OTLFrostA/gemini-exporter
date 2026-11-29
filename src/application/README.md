# Application

Implements the frozen [Application design](https://app.notion.com/p/3fb5d4d759e181169ed3dfed880a093a).

- `scanAll`: Recent scan, one startup Coverage snapshot, committed-page counters
  from L1 and trusted boundary decisions from L2. Each committed page publishes an
  invalidation through the host port without waiting for UI observers. No persistent scan session.
- `runExport`: bounded source/resource pipeline with ordered format/deliver/record processing
  shared by Popup, Options and Background Live Save. Task Provider construction
  belongs to L1. Local reads are validated by L2 before composition.
- `importTakeout`, `importOpenAI`: offline archive import workflows orchestrating L1 archive
  decoding, L2 Detail admission, lazy task-resource retention and invalidation through the host port.
- `vault/`: optional encrypted vault sync. The engine orchestrates `vault/transport/`
  (local folder & v2 Cloud Vault clients), L3a keyring and outbox storage, and L2 admission
  of restored records. This workflow is independent of file export and Live Save.
- `getSettings`, `updateSettings`, `isLiveSaveEffective`: defaults and explicit
  patches; ineffective Live Save does not reset the user's enabled preference.
- `clearLocalExportRecords`: clear export history only.
- `clearLocalScanRecords`: clear Index, Detail, Coverage and export history for the selected
  account, retaining accounts, files and directory handles.

Initial source refresh/read runs sequentially, overlapping an ordered resource/render
consumer with up to three in-flight attachment acquisitions. Folder commits run
independently, with at most three active file groups and eight pending conversations
(including their snapshots, readers and acquired bytes). Each group writes up to three
files concurrently. Backpressure bounds the pending window; a slow commit does not
block downloads within that window. Different keys can finish out of order, while
duplicate keys and body corrections wait for their earlier writes. Cancellation drains
started writes and acquisitions before releasing readers, without starting queued
writes. Attachment expiry recovery still refreshes once through L1.

Browser output with multiple physical files automatically becomes one ZIP. Folder
output writes Markdown, HTML and JSON documents before their attachments and
finalizes each ExportRecord only after actual delivery. Cancellation preserves
records for already delivered groups.
There is no `useZip` option or alternate Live Save writer. Live Save submits
Markdown + Folder Writer with `skipUnchanged: false` after a changed passive Detail
commit or a verified reply-completion event. Following the 2026-10-20 design decision,
reply completion requires an answered candidate and a complete successful response,
without a separate cloud-history persistence token. It sets `refreshDetail: true`
on unified Export: Application acquires
full source Detail through L1 Client, then rereads accepted L2 Domain before export.
Sniffer only observes and admits facts; it never initiates acquisition. With disk
saving disabled (or a different default format), verified completion still calls
Application `refreshConversation` to update L2 source facts and the updated badge,
without resource download, file delivery or an ExportRecord write. Passive Detail
events do not trigger active acquisition. An unavailable writable directory fails
before the disk-export workflow starts. Same-Key
saves are serialized with coalesced trailing events so later replies are retained.
A transient refresh failure may export usable cached Detail as partial. If a Detail fetch confirms deletion, the export can use the stored snapshot and record `exportedFromLocal`. A missing snapshot fails that key. A confirmed delete action observed on the provider page still triggers same-key cleanup.

`python3 tests/run_tests.py --filter application` runs workflow unit tests with
external IO doubles. `npm test` also runs cross-module suites and production
browser integration, including real downloads, ZIP, PDF sandbox and a stored
native directory handle. Fixture network tests do not establish live Google
protocol compatibility or service-worker survival across browser restarts.
