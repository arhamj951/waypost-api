# Plan

Waypost is built in ten stages. Each one is useful by itself, has an issue in both repositories, and is finished when its check passes.

| | Stage | It's done when |
|---|---|---|
| 1 | Accounts, organisations, invites, roles | Two organisations can't see each other's data, and a removed person loses access at once |
| 2 | Library and documents | Someone can create, find, star and edit a document, and it saves itself |
| 3 | Pathway editor | Someone can draw a pathway, undo, close the tab and find it as they left it |
| 4 | History and restore | Any save can be opened and restored, and nothing is lost by doing it |
| 5 | Publishing | A double click makes one version, and a failure halfway changes nothing |
| 6 | Comments, approvals, locks, notices | Publishing waits for approvals, and an old tab can't write over a lock |
| 7 | Compare and build | Two versions can be merged step by step into a new pathway |
| 8 | Quizzes and assignments | Someone can go from an assignment to a result, and editing a quiz keeps old results right |
| 9 | Ask the library | Covered questions are answered with sources, and the rest are refused |
| 10 | Reading, sharing and printing | Someone can follow a pathway one step at a time on a phone |

## Decisions

- **An item and its versions are separate.** The item holds its name, people and status. Each version holds content, and can't change once it's live.
- **Every step has a tracking number** that survives copying and publishing. Comparison depends on it.
- **Evidence is stored with the step.** History then shows evidence as it was at the time.
- **Autosave sends only what changed,** so two people editing different steps don't overwrite each other.
- **Publishing happens in one transaction.** Telling people comes after it, and can be retried without sending anything twice.
- **The API holds every rule.** The web app hides buttons as a courtesy.
