---
layout: ../../layouts/Docs.astro
title: Async Jobs
group: koa
order: 3
---

An async job runs a shell command in the background so the agent can work on something else at the same time. For example:

> Run the upload tests in the background while you check how the client handles a lost connection.

The agent can start a job directly. If a command the agent runs with the `bash` tool is still running after **60 seconds**, koa automatically turns it into an async job. The command keeps running, and the agent can continue with other work.

The agent can read the job’s log while it runs. When the command finishes, koa sends the agent the exit status and the last part of the output. The agent can investigate any failures and report back in the topic.

The agent can also start a development server as a service and stop it when it’s no longer needed.

## Follow a job

Select the running job under its topic in koa or in the Kido.app sidebar. You can watch the output as it arrives or click **Stop** to end the job. Select the topic again to return to the agent.
