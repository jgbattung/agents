# Visual Round for the /spec Interview

The `spec` role reads this file only when the project's Visual alignment workflow option is `on` and the request adds or changes a UI surface. Questions about anything else stay in chat.

## Small addition

This is the single definition of a small addition. `/spec` and the Reviewer read it here.

- **Trigger:** with Visual alignment `on`, any UI change or addition gets a Lavish round, unless every item is a small addition.
- **Small addition:** reuses an existing component unchanged (same variant and styling), in an existing slot of an existing screen (a row in a list, a column in a table, a field in a form, an item in a menu, an option in a select), and moves, resizes or restyles nothing around it; or a copy/label-only change.
- **Never small:** a new page or route; a new card, panel, dialog, sheet or drawer; a new component or component variant; any layout change, including mobile arrangement; a navigation-structure change; a new empty, error or loading state; anything on the dashboard.
- **Tie-breaker:** if two reasonable designers could produce visibly different results, it is not small.
- The spec lists each small-addition exception with its reason.

## Round

1. Classify every UI item in the request as a small addition (with its reason against the definition above) or as a surface that needs a mockup. When every item is a small addition, run no round and return the exceptions with their reasons to `spec` Step 5, for the draft's Visual decisions.
2. The spec slug must already be chosen and validated: in `spec` Step 4 item 6 (a round during the interview) or in `spec` Step 5 (the first round runs at the Step 7 gate, because a small-only draft gained a non-small surface in the draft review or at the gate). Use that slug for this round and keep it for every later round and for the draft. Never choose a new slug here. Create no mockup before the slug is valid.
3. Read `SKILL.md` in this folder in full and follow its workflow, opening the `input` playbook before writing HTML.
4. Before creating `.lavish/` or any file in it, exclude it from git without modifying `.gitignore`:
   ```bash
   f="$(git rev-parse --git-path info/exclude)" && mkdir -p "$(dirname "$f")" && { grep -qxF '.lavish/' "$f" || echo '.lavish/' >> "$f"; } && git check-ignore -q .lavish/
   ```
   `.lavish/` is local review state, same as `.gsd/`. Never stage or commit it. If the command fails, create nothing under `.lavish/`, delete nothing (a `.lavish/` that already exists keeps its files), then still run steps 5 and 6, writing each mockup to `.gsd/specs/<spec-slug>/<surface>.html` in place of `.lavish/<spec-slug>/<surface>.html`. Skip steps 7 to 11 and take the exclude-check fallback of step 12.
5. When the spec selected `impeccable`, run its `context` command once, with the target project as the working directory, as Setup step 1 of impeccable's `SKILL.md` says (`impeccable.cmd` on a Windows shell without `sh`). If the launcher fails, read the root `PRODUCT.md` and `DESIGN.md` instead. Render the mockups faithfully to that context. Use no other impeccable command, approval round or reviewer.
6. Write one mockup per non-small surface at `.lavish/<spec-slug>/<surface>.html` (`<surface>` in kebab-case), built from the project's existing components, tokens and layout patterns:
   - self-contained: styles inline or from a CDN, images as a data URI, no local asset files;
   - responsive, rendering at 1440x900 and 390x844;
   - every proposed state shown (for example populated, empty, error, dialog open), each reachable by URL hash `#<state>` and by a visible state switcher, unless the surface needs another way, which the Visual decisions entry then names.
7. Build the review page at `.lavish/<spec-slug>-round-<n>.html`:
   - per surface, the mockup embedded by relative path (`<spec-slug>/<surface>.html`) at both viewports, with approve and annotate controls;
   - each open look-and-feel question numbered, as in the chat interview, its options rendered as mockups in the project's own design system with the **Recommended** option marked, and answer controls (`input` playbook).
8. Open the session and run the foreground poll per the skill. The artifact MUST open in the user's system default browser, never an editor-integrated or simple browser: `lavish-axi` opens the default browser itself, so do not pass `--no-open` and do not set `LAVISH_AXI_NO_OPEN`. If the session URL comes back with status `ready` (auto-open failed), open the default browser explicitly with the returned URL - `start "" <url>` on Windows, `open <url>` on macOS, `xdg-open <url>` on Linux - and never through an IDE preview.
9. Treat artifact feedback like a chat answer: apply a requested change, update the mockup file, reply with `--agent-reply`, and poll again.
10. When a surface is approved, copy its file as it stands to `.gsd/specs/<spec-slug>/<surface>.html` (create the folder). A surface changed after its approval (later in the interview, by the draft review, or at the approval gate) is approved again and copied again. A surface first introduced by the draft review or at the gate is classified and, when not small, gets a round under the same retained slug before the approval block is presented. Never write to `.gsd/specs/<spec-slug>/` once the spec is approved.
11. When every surface is approved and every question answered, end the session (`npx -y lavish-axi end <html-file>`) and return the answers, approved surfaces and states to the interview, which continues in chat.
12. **Fallbacks (never block the interview on Lavish):**
    - `lavish-axi` fails to launch (restricted sandbox, npx failure, browser failure): still write the mockups and copy them to `.gsd/specs/<spec-slug>/`. Ask the user in chat to open each copied file in the system default browser (`start "" <file>` on Windows, `open <file>` on macOS, `xdg-open <file>` on Linux), and take approval or comments in chat. After each change, update the mockup and copy it again; approval applies to the file as last copied. Ask the round's questions in chat.
    - The exclude check of step 4 failed: the mockups are prepared by steps 5 and 6 (same context, components, self-contained, responsive and state-access requirements); only their destination and the approval interaction differ. Write them directly to `.gsd/specs/<spec-slug>/` (already git-excluded), build no review page, and use the same chat flow as the launch fallback: ask the user to open each file in the default browser, take approval or comments in chat, and update the file after each change. Approval applies to the file as it stands.
