# Automations

<!-- Meta description: Create, run, and manage nanobot scheduled automations, background checks, and local triggers. -->

Automations let nanobot run tasks on its own—reminders, daily summaries, CI follow-ups, local script reports, or quiet background checks.

Always create an automation from the WebUI topic or chat channel where you want its replies to appear. Keep `nanobot gateway` running (your WebUI or TUI already runs one; use `nanobot gateway --background` to keep it alive after closing the terminal).

## Choose an Automation Type

| Type | Starts from | Best for | How to create |
|---|---|---|---|
| **Scheduled automation** | A time, interval, or cron schedule | Reminders, daily reports, [background checks](#background-checks) | Ask nanobot in the target chat |
| **Local trigger** | Running `nanobot trigger ...` from a script or webhook | CI failures, local scripts, external event alerts | Ask nanobot in the target chat, or send `/trigger <name>` |

## Scheduled Automations

To create a scheduled task, just ask nanobot in the chat where you want the results delivered:

```text
Every weekday at 9am, check open pull requests and summarize blockers here.
```

```text
Tomorrow at 4pm, remind me to send the release notes.
```

- **Schedules:** Supports one-time dates, recurring intervals, and cron expressions (with optional IANA timezones like `America/Vancouver`).
- **Delivery:** By default, nanobot sends the final reply back to the chat where the task was created—you do not need to mention a chat ID or channel name. If you want a task to send to additional chats or recipients, say so explicitly in the instructions.
- **Edit, pause, or inspect runs:** You can manage tasks right in chat—for example, *"Move my daily report from 9am to 10am"*, *"Pause my daily report"*, or *"Show the last five runs of my daily report"*—or use the WebUI **Automations** view.

### Background checks

For a background check, tell nanobot what to check, how often, and when to notify you:

```text
Every 30 minutes, check the weather in Vancouver, BC. Only notify me here if a storm warning is in effect.
```

Every scheduled task, including existing reminders and reports, runs in a new background chat without the original conversation history. Include everything the task needs in the instructions. For conditional checks, say when to notify you. If there’s nothing to report, the original chat stays quiet.

Different tasks can run at the same time. Results for the same chat may share a reply, but each run keeps its own result. Taking over a task before it submits its result prevents a notification. Taking it over later does not retract a queued result.

### Change the chat for a scheduled task

To move a scheduled task to a different chat:

1. Open the task in WebUI **Automations**.
2. Pick a new destination under **Run and reply in** (chat-app destinations appear once their channel is running and nanobot has received a message there).
3. Review the task instructions—click **Edit instructions** if you need to update any hardcoded destination text.
4. Click **Confirm change** (or **Save and change**).

Future replies go to the new chat. The task still runs from its instructions, not that chat’s history. Previous messages stay in the original chat. Note that members of the new chat will see future results, and moving a task does not isolate workspace files or shared memory.

## Local Triggers

Local triggers let a shell script, CI job, or webhook start a background task and send results to a specific chat. Like a scheduled task, each run starts without the chat’s history. Include the instructions and any notification conditions in the message.

1. In the target chat or WebUI topic, ask nanobot to create a local trigger and give you its delivery command. You can also list, pause, resume, or remove that chat's triggers by asking nanobot. To create one manually, send:

```text
/trigger PR review
```

2. In the WebUI, copy the command from the creation notification or from the trigger's details in **Automations**. In text channels, nanobot replies with the trigger ID and command:

```bash
nanobot trigger trg_8K4P2Q9X "Review PR #4502"
```

3. Run that command whenever an event happens, or pipe longer output through stdin:

```bash
generate-report | nanobot trigger trg_8K4P2Q9X
```

If a check should stay quiet when there is nothing to report, say so in the message. The run is still recorded in **Automations**.

Keep the selectors in the copied command when you use it in a script. If the named home already pins the gateway's workspace, `--home` is enough:

```bash
nanobot --home ~/.nanobot-work trigger trg_8K4P2Q9X "Nightly report"
```

When the workspace comes from config, the copied command includes its absolute `--workspace` path so a different working directory or a config edit won't redirect the message. Without `--home`, you can also specify the workspace directly:

```bash
nanobot trigger --workspace ./bot-a/workspace trg_8K4P2Q9X "Nightly report"
```

> [!NOTE]
> nanobot does not host a public webhook. Have a trusted receiver verify the event and run the copied command on the gateway host. A trigger ID is not a credential; pausing the trigger does not stop the sender.

## Existing Heartbeat Instructions

After upgrading, the gateway imports existing `<workspace>/HEARTBEAT.md` instructions once as a background check scheduled every 30 minutes. If Heartbeat was disabled, the task stays disabled. Reports go to a dedicated WebUI topic instead of your most recently active chat.

Use **Automations** to edit the instructions or schedule, pause, resume, or delete the task. Later file edits and `gateway.heartbeat` settings no longer control it.

## Manage Automations in WebUI

Open **Automations** in the WebUI to:

- Filter by status (**All**, **Active**, **Disabled**, **Needs attention**).
- Search by name, instructions, chat, schedule, or status (e.g. `chat:WeChat`, `status:paused`).
- Run a scheduled automation immediately, pause/resume it, rename it, or delete it.
- Copy the `nanobot trigger ...` command for a local trigger.

## Delivery and Reliability

Keep these behaviors in mind when relying on automations:

- **Missed schedules after downtime:** If the gateway was stopped during a scheduled time, nanobot does **not** replay missed runs when it restarts. Recurring schedules simply wait for their next future run; one-time tasks in the past will not run automatically.
- **Exact clock times:** Use a cron expression (not an interval) when exact wall-clock timing matters, since intervals recalculate after a run finishes.
- **Retry on channel failure:** If a chat app is temporarily unreachable before a scheduled reply is sent, the gateway automatically retries for up to one hour (without re-running the model). If a send times out mid-flight, nanobot will not auto-retry to avoid duplicate messages—check the destination first.
- **Local triggers:** Trigger messages wait in a durable workspace queue if the gateway is offline. A busy chat does not block the check. Delivery is **at-least-once** (a restart mid-run can replay a trigger), so external scripts should tolerate duplicate messages safely.

## Troubleshooting

- **Automation never runs:** Confirm `nanobot gateway` is running, the automation is enabled, and it is linked to a chat.
- **Local trigger sits waiting:** Make sure `nanobot trigger` uses the same `--config` or `--workspace` as the running gateway.
- **Scheduled message did not arrive:** Check the task's run history in **Automations** and `nanobot gateway logs` for channel errors.

## Related Docs

- [WebUI Automations](./webui.md#automations)
- [In-Chat Commands: Local Triggers](./chat-commands.md#local-triggers)
- [CLI Reference: Local Triggers](./cli-reference.md#local-triggers)
- [Long-Running AI Agent Guide](./guides/long-running-ai-agent.md)
