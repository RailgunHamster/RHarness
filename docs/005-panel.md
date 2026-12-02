# 005 Panel

Open **Superagent** in the DeepSeek Harness Web sidebar to supervise the agent. The panel prioritizes work that needs a person, then system health and history. This document builds on [000 Philosophy](000-philosophy.md) through [004 Prompts](004-prompts.md).

## Three questions

Opening the panel answers three questions, in this order:

1. Does anything need me now?
2. Is the system healthy and doing the right things?
3. What is the history of one piece of work, from Trigger through Eval to Ticket?

## Tabs

The tabs follow the workflow: **Overview**, **Source**, **Trigger**, **Eval**, **Execution**, and **Settings**. Until repository and account setup succeeds, Overview shows what is missing and links to the relevant setting.

| Tab | Shows |
| --- | --- |
| Overview | Tickets needing action, system problems, activity counts for the last 24 hours, and Executor load. Each block links to its detailed page |
| Source | Source state, setup problems and non-zero counts. Filtered Triggers and dropped messages cover the same 24-hour window as Overview |
| Trigger | Threads filtered by Subscribed, Evaluating, New Triggers in 24 h, or All Threads. Each Thread shows its Triggers newest first, Decisions and Subscriptions |
| Eval | Decisions with their reason and matched rules |
| Execution | Executor state, Pause processing, and Tickets filtered by Open, Pending, Working, Waiting for a Trigger or Ended. Ticket details show actions, authorization, waiting Inputs, Subscriptions and Assignments |
| Settings | Sources, Eval, Execution, Prompts and Deployment. Each group includes its save history |

### Reading individual records

A dropped message links to its Ticket, or to its Thread when it has no Ticket. The Source page explains whether its conversation disappeared or the Source stopped listening to it.

A human follow-up still owned by an Executor is marked **Delivered to Ticket**, without an Eval. The Thread also shows hand-back reasons and context-only Subscriptions. **Evaluate again** can send that follow-up to Eval, or retry a Trigger with no effective judgement: one filtered by its Source, an unavailable Eval, or a delivered message with neither a non-stop Decision nor an Executor acknowledgement.

Ticket details show the originating Trigger, Decision and reason, scope and Policy version. Assignments and secondary details are folded below the immediate actions. **Retry** is available for failed Input delivery or a Ticket waiting for a person after a blocked or failed Report. Ended Tickets show outcomes such as **Pull request merged** or **Stopped by a person**.

## Standalone workspace

The **Nodes** button shows how many configured nodes this panel can reach. While the page is visible it checks every 20 seconds. In **Nodes and connections**, run **Test connections** for a directional matrix. Each paired node measures HTTP round trips and a 256 KiB download from each reachable peer. Select a cell to inspect its samples, attempted addresses, and the target's model queue. An unreachable node cannot supply its own row. Those outgoing links stay untested. Transfer rates include request overhead and concurrent traffic.

**Assistant notices** (助理提示) appears beside Personal Assistant. Open a row for the full event, source and structured data. Mobile users can expand the list above the chat. The rail loads on opening and on **Refresh notices**. It initially shows 12 entries and can expand to 50. When Personal Business Skills is enabled, the same list includes the existing Feishu daily briefs, to-dos and K-line reports.

Local producers post JSON to `/orchestrator/standalone/assistant/events` on loopback with `x-orchestrator-request: 1` and `Content-Type: application/json`. Required fields are `source`, `key`, `title`, and `text`. Optional fields are `type`, JSON `data`, ISO UTC `at` and `severity` (info, warning, critical, recovery). Reuse the same key for retries. Each origin node retains its own events and other paired dashboards retrieve them over a signed channel. Critical events queue a delivery to the configured owner's Feishu DM. The local event survives delivery failures.

**Nodes → Storage health** reads the selected owner's saved snapshot. **Refresh storage** explicitly collects a new one. Windows reports fixed volumes, storage pools and virtual disks. Linux reports root filesystem capacity. Explicit devices in smartd.conf supply SMART data where smartctl is installed. A disk in standby keeps its last observed readings with their timestamp. Paired nodes cache signed snapshots for offline viewing. Up to 180 samples per node are retained, with the latest 30 available for inspection. Reading a dashboard, a chat, or the network heartbeat never starts a disk self-test.

The assistant can read history with `storage_health_check`. Asking for a short or long test creates a review card tied to the disk identity. Only approval starts the test on its owner. Open the card and refresh to view progress or the most recent result. On Windows, RHarness reads new warnings from the existing smartd Application log independently of manual SMART collection. Mirror and counter changes are compared when storage is refreshed. The private pack may override disk warning/critical temperature thresholds or silence storage Feishu delivery with `storageHealth.warningTemperatureC`, `criticalTemperatureC` and `feishuCritical`.

The standalone page puts **Local chat** first, directly on the page, followed by the management tabs and **Live execution**. Header links jump to each area. Conversation ID, sender and auto-accept settings are folded under **Conversation settings**; edit the ID and choose **Switch** (or press Enter) to change topics. **New topic** starts a separate conversation without carrying the previous topic's draft into it.

The local composer saves every text edit immediately in this browser's local storage, together with the reply target for that topic. The selected conversation, sender and auto-accept preference also survive refreshing, closing and reopening the panel. Image drafts use IndexedDB separately so large attachments do not exhaust text storage. Each topic restores its own draft. Only a successful send clears its text, reply target and attachments; failed sends keep them available. Saving, restoring and storage failures are shown beside the composer. This is browser-local recovery, not synchronization across devices or origins; clearing site data also clears drafts.

Choose PNG, JPEG, WebP or GIF images, paste a screenshot into the message field, or drop images onto the composer. Preview or remove attachments before sending, including messages containing only images. Each message accepts up to eight images, at most 8 MiB each and 12 MiB total. **Ctrl/Cmd + Enter** sends; Enter alone remains available for newlines. Replies and original images remain visible in the conversation; **Reply** associates a follow-up with a specific message and focuses the composer. Scroll up to read history, then use **Jump to latest** to resume following new messages.

**Live execution** below the management area automatically follows a running Ticket's worker, with a selector for other Sessions. Public assistant text and tool progress refresh every second, including partial replies when the provider streams them. The execution status has a visible text label, and tool details are folded by default. Turn off **Follow** or scroll up to read earlier replies without jumping to the latest text. **Open full session** opens the same feed with folded raw events and manual role tools. The supplementary `docs/panel-design-review.md` records the design reasoning and remaining improvements.

## Settings groups

- **Sources:** one card per Source with its switch, fields and verified account facts. GitHub also offers receive-all switches for new Issues, pull requests, comments and default-branch CI. Polling and read limits are under Advanced.
- **Eval:** the Policy version and rules, followed by **On each Source** and the Eval settings. Each Source tab contains its allowed list, membership sync, admission table and bot list. Sync runs at startup and on **Sync now**. The admission table distinguishes receiving scope, sender membership and whether the message addresses the agent. Eval settings select the accept mode, timeout and assessment model.
- **Execution:** worker model, concurrency, directory root, prepare command and blocked commands. Clicking an available variable inserts it into the prepare command.
- **Prompts:** **Edit** changes team sections, built-in parts and skills. **Full prompt** shows the assembled text and compares it with saved text or defaults. **History** lists versions. Edited built-in parts are marked changed and can be reset; templates list their required placeholders.

  An upgrade that changes an overridden default marks it **Default updated** (默认内容已更新). The panel compares the old and new defaults above the team's text. If the old default was not recorded, it compares the team's text with the new default instead. Choose **Keep my text** or **Use the new default**. Overrides for removed parts are listed below the tab bar and dropped on the next save.
- **Deployment:** startup problems with **Check again**, the state directory and machine limits. Saved limits apply without restart. The DeepSeek Harness Plugin Manager exposes the same page.

## Search

The header search finds Triggers by text, id, Feishu message id or a stored link, such as a GitHub comment URL. A Feishu link missing from the original message becomes searchable only after the host reads it during the current process lifetime.

Search also finds Threads by references such as `#12` or a GitHub URL, and Tickets by title or a matching Thread.

## Principles

1. **Focus on what matters.** Every element answers one of the three questions, or it is removed. A number appears only when it changes what the supervisor does.
2. **Precise definitions.** Categories have checkable definitions, are mutually exclusive and cover every case, as the Ticket stages do. A label says whom a row waits for and what it needs, not an internal status code.
3. **One place per concept.** Source state belongs in Source; Threads and Triggers in Trigger; Decisions in Eval; Tickets in Execution. Settings are grouped by the concept they configure. Overview summarizes these pages and links to them instead of becoming another detailed view.
4. **Domain structure.** The panel uses the domain terms. Internal identifiers appear only in folded details, and names replace identifiers where they can be resolved.
5. **Honest state.** A count equals the length of the list it links to, and no state contradicts another fact.
6. **Quiet by default.** Healthy states take no extra space. Problems must be actionable; a one-off network error is not enough. Rows needing a person offer their action directly. Keep page explanations to one sentence and put further detail in the (?) tooltip. Destructive actions require confirmation.
7. **Consistent controls.** Use DeepSeek Harness design tokens and control behavior. The same information should look the same throughout the panel. Each settings block has one save bar, visible only while changes exist, a save runs or a save fails.
