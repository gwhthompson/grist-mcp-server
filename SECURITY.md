# Security policy

## Report a vulnerability

Report a security problem privately, through
[GitHub Security Advisories](https://github.com/gwhthompson/grist-mcp-server/security/advisories/new).
Do not open a public issue for it. We aim to acknowledge a report within a few working days.

## What the model can do

The model that calls this server acts with the access of your API key.
Its tools can reach any document that the key's user can open, except where the README says that [Grist refuses](README.md#access-and-your-api-key).

**Text in a document can mislead the model.** The model reads the cells that a tool returns, and a cell can hold instructions that somebody else wrote.
If the model follows them, it can:

- read another document
- copy what it read into a document that other people can open
- change or delete data
- add a custom widget that loads a web page from any address and has full access to the document

The server refuses a call that does not have the right form. It cannot tell a change that you asked for from one that a cell asked for.

To limit the harm:

- Use the key of a Grist user who can open only the documents you need. If you only want to read, give that user view access.
- Set your client to ask you before it runs `grist_apply_spec` or `grist_create_document`, and read what it is about to send.
- Take most care with a document that people you do not trust can write to, for example through a form.

## Your API key

The server never returns the key in a tool result.
The README says [where the server sends it](README.md#access-and-your-api-key).

Your MCP client may keep the key in a file. Claude Code, for example, keeps it in `~/.claude.json`.
A model that can read files on your computer can read the key there.

## SQL and formulas

- `grist_query` sends SQL to Grist, which runs only `SELECT` statements.
- Formulas that the model writes run on the Grist server, as formulas that a person writes do. This includes a test with `mode: "validate"`.
- Grist Core runs formulas with no sandbox unless its operator sets one up. Without one, a formula can run any Python code on that server. If you host Grist yourself, set [`GRIST_SANDBOX_FLAVOR`](https://github.com/gristlabs/grist-core#sandbox-related-variables).
