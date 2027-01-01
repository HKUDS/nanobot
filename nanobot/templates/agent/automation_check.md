{{ 'Local trigger' if kind == 'local_trigger' else 'Scheduled run' }} started at {{ started_at }} (gateway time). Complete the task now. Do not guess the date, schedule the task again, or send messages directly.

{{ message }}

Return the actual result in the user's language, including facts, links and any attachment paths needed to deliver it. For a reminder, return the reminder itself. The parent agent will report your result without repeating the work.

If the task calls for silence (for example, its notification condition was not met), reply with exactly NO_NOTIFY and nothing else. Never treat a failed check as an all-clear.
