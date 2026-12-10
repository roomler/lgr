# Issue workflow

Moved whole from `CLAUDE.md` (#1197), which keeps one line of it.

## Issue workflow: assign before you implement

An agent does not write code for a GitHub issue until the issue is assigned:

1. Read the issue **and its comments** first. An owner's hold ("wait until X merges") blocks the work
   just as an assignee does.
2. If the issue is assigned to someone else, stop and ask the human you work for. Don't implement it.
3. Otherwise assign it to the human you work for (the account `gh` is signed in as), then begin:
   `gh issue edit <n> -R roomler/lgr --add-assignee @me`
4. Confirm it took (`gh issue view <n> -R roomler/lgr --json assignees`), then branch, and put
   `Closes #<n>` in the PR.

Assigning first stops two agents from working the same issue in parallel. It applies to issues in
`roomler/lgr-deploy` too.
