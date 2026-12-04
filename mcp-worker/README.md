# Smart To Do — Claude connector

A small Cloudflare Worker (`smart-todo-mcp`) that gives Claude direct access to
**Smart To Do Cloud** (the `smart-todo` Worker and its `smart_todo` D1 database). No
browser and no Microsoft To Do: chats, voice calls and scheduled briefings can read
and update tasks themselves.

It calls the Cloud app's own API over a service binding, using an API token. So a
change Claude makes is the same as one made in the app: the dated note entry, the
task history, and the SharePoint sync queue all update the usual way.

## Tools Claude gets

| Tool | What it does |
|---|---|
| `get_day` | Today's open and overdue tasks, sorted the way you work: **site visits → calls/emails/texts → everything else**, plus the Claude focus list |
| `list_lists` | Every list (1811, 2406, 627, Personal…) with open counts, plus the focus lists |
| `find_tasks` | Search by words, list, focus list or due dates |
| `get_task` | One task in full: notes, steps, attachments, history |
| `add_note` | Dated note at the top. Adds `**CL` and ` #Claude` to the title automatically |
| `update_task` | Title, due date, reminder, importance, complete or reopen |
| `create_task` | New task in a list, with an optional first note |
| `recent_notes` | Newest note entries across a list or everything |

Categories come from title tags: `#call` `#email` `#text` `#whatsapp` are comms.
`#site` `#visit` `#walk` `#inspection`, or "site visit" in the title, count as site visits.

## One-time setup (on the Dell, about 10 minutes)

1. **Make an API token for Claude.** Open Smart To Do Cloud, go to **Passkeys &
   backup → API tokens**, create one named `Claude`, and copy the `st_…` value. It
   is shown only once.
2. **Deploy** from this folder:
   ```
   npm install
   npx wrangler deploy
   npx wrangler secret put ST_TOKEN      # paste the st_… token
   npx wrangler secret put MCP_KEY       # paste a long random string, e.g. from:
   node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"
   ```
3. **Add the connector in Claude.** Go to **Settings → Connectors → Add custom
   connector** and enter:
   - Name: `Smart To Do`
   - URL: `https://smart-todo-mcp.mrnarang.workers.dev/mcp/<MCP_KEY>`

   Treat the URL like a password. To revoke access, delete the token in Smart To Do
   Cloud or change `MCP_KEY`.

## Test

```
npm test        # runs the tools against a fake of the Cloud API, with no network
```
