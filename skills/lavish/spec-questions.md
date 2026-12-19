# Visual Questions for the /spec Interview

The `spec` role reads this file only when the project's Visual alignment workflow option is `on` and the current interview round holds questions about UI look and feel. Questions about anything else stay in chat.

1. Read `SKILL.md` in this folder in full and follow its workflow, opening the `input` playbook before writing HTML.
2. Build the artifact at `.lavish/<spec-slug>-round-<n>.html` containing only this round's look-and-feel questions:
   - each question numbered, as in the chat interview;
   - under each, its options rendered as mockups in the target project's own design system, with the **Recommended** option marked;
   - answer controls for every question (`input` playbook).
3. Immediately after creating the `.lavish/` directory, exclude it from git without modifying `.gitignore`:
   ```bash
   f="$(git rev-parse --git-path info/exclude)" && mkdir -p "$(dirname "$f")" && { grep -qxF '.lavish/' "$f" || echo '.lavish/' >> "$f"; } && git check-ignore -q .lavish/
   ```
   `.lavish/` is local review state, same as `.gsd/`. Never stage or commit it. If the command fails, remove the `.lavish/` directory, build no artifact, and ask this round in chat (the fallback of step 7), so `.lavish/` never stays untracked.
4. Open the session and run the foreground poll per the skill. The artifact MUST open in the user's system default browser, never an editor-integrated or simple browser: `lavish-axi` opens the default browser itself, so do not pass `--no-open` and do not set `LAVISH_AXI_NO_OPEN`. If the session URL comes back with status `ready` (auto-open failed), open the default browser explicitly with the returned URL - `start "" <url>` on Windows, `open <url>` on macOS, `xdg-open <url>` on Linux - and never through an IDE preview.
5. Treat artifact feedback like a chat answer: apply a requested change, update the artifact, reply with `--agent-reply`, and poll again.
6. When the user has answered every question, end the session (`npx -y lavish-axi end <html-file>`) and return the answers to the interview, which continues in chat.
7. **Fallback:** if `lavish-axi` fails to launch (restricted sandbox, npx failure), ask the questions in chat. Never block the interview on Lavish.
