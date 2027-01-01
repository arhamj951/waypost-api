# Waypost API

The server behind [Waypost](https://github.com/arhamj951/waypost-web), where a clinic writes its care pathways and documents, publishes numbered versions, compares them and teaches them.

Node, TypeScript, GraphQL and PostgreSQL.

## Start it

```sh
npm install
npm run dev
```

It listens on http://127.0.0.1:5181. PostgreSQL runs inside the app and keeps its data in `data/`, so there's nothing else to install. Set `DATABASE_URL` to use your own server.

## How it's built

- **Organisations are separated by the database itself.** Row-level security means a query that forgets to filter still can't see another organisation's rows.
- **Secrets are stored as hashes.** That covers passwords, sessions and invite links.
- **Access changes apply at once.** Roles are read on every request.

`npm test` runs against a real PostgreSQL database.

The build plan is in [PLAN.md](PLAN.md), and each stage is a GitHub issue.

Don't put patient information in Waypost. It isn't built or checked for that.
