# Waypost API

The server behind [Waypost](https://github.com/arhamj951/waypost-web), where a clinic writes its care pathways and documents, publishes numbered versions, compares them and teaches them.

Node, TypeScript, GraphQL and PostgreSQL.

## Start it

```sh
npm install
npm run demo   # optional: fills a demo clinic, and prints how to sign in
npm run dev
```

It listens on http://127.0.0.1:5181. PostgreSQL runs inside the app and keeps its data in `data/`, so there's nothing else to install. Set `DATABASE_URL` to use your own server.

Stop the server before running the demo script, because the built-in database allows one program at a time.

## What it does

- **Accounts and teams:** sign-up, invite links, four roles, and one account in several organisations.
- **Pathways and documents:** every save is kept and can be restored. Two people can edit different steps at once, and only a clash on the same step needs a decision.
- **Publishing:** numbered versions that never change afterwards, with authors, notes, a review date, approvals and a date to go live.
- **Teamwork:** comments on a step, edit locks, notices and live updates.
- **Compare and build:** finds what changed between two versions, and makes a new pathway from parts of both.
- **Quizzes:** given to people with a due date, and tied to the version they were written for.
- **Ask:** answers a question from published items only, shows its sources, and refuses when nothing covers it.
- **Share links:** one item, no account needed, removable at any time.

## How it's built

- **Organisations are separated by the database itself.** Row-level security means a query that forgets to filter still can't see another organisation's rows.
- **Secrets are stored as hashes.** That covers passwords, sessions, invites and share links.
- **Access changes apply at once.** Roles are read on every request.
- **Publishing can't happen twice.** Each attempt has its own key, so a double press or a retry gives the same version.

`npm test` runs against a real PostgreSQL database.

## Answers written by Claude

Without any setup, Ask shows the published passages that match a question. To have Claude write a short answer from them:

```sh
ant auth login   # or set ANTHROPIC_API_KEY, ant CLI: https://platform.claude.com/docs/en/cli-sdks-libraries/cli/quickstart
WAYPOST_AI=on npm run dev
```

The question and the matching passages are then sent to the Claude API. An answer is only shown if it points to passages that were really sent.

## Not built yet

The build plan is in [PLAN.md](PLAN.md). What's left is in the [open issues](https://github.com/arhamj951/waypost-api/issues).

Don't put patient information in Waypost. It isn't built or checked for that.
