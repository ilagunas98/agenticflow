import { useEffect } from 'react';
import { Link, useLocation } from 'react-router-dom';

const SECTIONS = [
  { id: 'what-happens', label: 'What connecting does' },
  { id: 'setup', label: 'Connect to GitHub' },
  { id: 'tokens', label: 'Where the token lives' },
  { id: 'publishing', label: 'Publishing your code' },
  { id: 'troubleshooting', label: 'When it fails' },
  { id: 'loop-start-sync', label: "When a loop won't start" },
  { id: 'ssh', label: 'Using SSH instead' },
  { id: 'server-settings', label: 'Server settings' },
  { id: 'updating', label: 'Updating this app' },
  { id: 'retention', label: 'Artifact retention' },
  { id: 'bug-reports', label: 'Bug reports' },
  { id: 'bug-hunt', label: 'Bug Hunt' },
  { id: 'scheduling', label: 'Scheduling a stage' },
  { id: 'usage', label: 'Usage limits and retries' },
  { id: 'autonomous-mode', label: 'Autonomous Mode' },
  { id: 'model-selection', label: 'Choosing a model' },
  { id: 'workspace', label: 'Where stages can write' },
];

function Code({ children }: { children: React.ReactNode }) {
  return <code className="help-inline">{children}</code>;
}

/**
 * In-app documentation for the things that can't be discovered from the UI they
 * belong to: attaching a GitHub remote (a repo, a token, and a server restart,
 * all outside this app), what pressing Update does to the server's own
 * checkout, and the three behaviours that act on their own between clicks —
 * artifact retention, scheduled stage starts, and the workspace guard.
 *
 * Written for the operator, not the maintainer: it explains what a feature
 * means for them and which traps to expect, and leaves the mechanism to
 * CLAUDE.md. Env-var defaults in the tables are mirrored from config.ts.
 */
export function HelpPage() {
  const { hash } = useLocation();

  // Arriving from a deep link (the Git remote panel points at #setup/#tokens)
  // is a client-side navigation, so the browser never resolves the fragment
  // itself — scroll to it here, or to the top when there isn't one.
  useEffect(() => {
    const target = hash ? document.getElementById(hash.slice(1)) : null;
    if (!target) {
      window.scrollTo({ top: 0 });
      return;
    }
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    target.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'start' });
  }, [hash]);

  return (
    <div className="page-narrow">
      <Link to="/" className="back-link">
        ← Projects
      </Link>

      <div className="page-header">
        <div>
          <h1>Help</h1>
          <p className="muted" style={{ marginTop: 4 }}>
            Connecting a project to GitHub, scheduling work around your usage limits, and what the app does
            to its own files.
          </p>
        </div>
      </div>

      <div className="help-layout">
        <nav className="help-toc" aria-label="On this page">
          {SECTIONS.map((s) => (
            <a key={s.id} href={`#${s.id}`}>
              {s.label}
            </a>
          ))}
        </nav>

        <div>
          <section className="help-section" id="what-happens">
            <h2>What connecting a GitHub repo does</h2>
            <p>
              Each project keeps its own git repository — the code Claude writes during Implementation and Bug Fix,
              committed as it goes. Connecting a remote gives that repository somewhere to publish to, so the work
              leaves this server and lands in a repo you and your team can read, clone, and review.
            </p>
            <p>You can publish two ways, and you choose per project:</p>
            <ul>
              <li>
                <strong>Push now</strong> — a button on the project&apos;s Git remote panel. Publishes whatever is
                committed right now.
              </li>
              <li>
                <strong>Auto-push</strong> — a checkbox. Publishes automatically each time a loop finishes. Loop
                completion is the first moment the code history is settled: rejecting an implementation review rewinds
                the repo, so pushing earlier would publish commits that are about to disappear.
              </li>
            </ul>
            <p className="callout-info">
              You only need a token for a <strong>private</strong> repo (and for any repo you want to push to over
              HTTPS, which is nearly all of them). Read on — the token never gets typed into this app.
            </p>
          </section>

          <section className="help-section" id="setup">
            <h2>Connect a project to GitHub</h2>
            <p>
              Five steps, in order. Steps 1–3 happen outside this app; step 3 needs access to the machine running the
              server, so do it before you open the form in step 4.
            </p>

            <div className="help-track">
              <div className="help-step">
                <div className="help-step-num">1</div>
                <div>
                  <h3>Create the repository on GitHub</h3>
                  <p>
                    On GitHub, click <strong>New repository</strong>. Give it a name, choose Public or Private, and —
                    if this project has already written code here — create it <strong>empty</strong>: no README, no{' '}
                    <Code>.gitignore</Code>, no license. An empty repo accepts the project&apos;s history cleanly. If
                    the repo already has commits and the project hasn&apos;t written any code yet, that&apos;s fine
                    too; you&apos;ll pull that history down in step 5.
                  </p>
                  <p>
                    Copy the <strong>HTTPS</strong> clone URL from the green <strong>Code</strong> button:
                  </p>
                  <pre className="help-code">https://github.com/your-org/your-repo.git</pre>
                </div>
              </div>

              <div className="help-step">
                <div className="help-step-num">2</div>
                <div>
                  <h3>Create an access token</h3>
                  <p>
                    GitHub needs proof you&apos;re allowed to push. On GitHub, go to{' '}
                    <strong>Settings → Developer settings → Personal access tokens → Fine-grained tokens</strong> and
                    click <strong>Generate new token</strong>:
                  </p>
                  <ul>
                    <li>
                      <strong>Repository access:</strong> Only select repositories → pick the repo from step 1. Scope
                      it to the one repo, not your whole account.
                    </li>
                    <li>
                      <strong>Permissions:</strong> under Repository permissions, set <Code>Contents</Code> to{' '}
                      <strong>Read and write</strong>. That is the only permission a push needs.
                    </li>
                    <li>
                      <strong>Expiration:</strong> your call. When it expires, pushes start failing with an
                      authentication error — replace the value in step 3 and pushing resumes. Nothing in this app needs
                      re-configuring.
                    </li>
                  </ul>
                  <p>
                    Copy the token now — GitHub shows it exactly once. (A classic token works too: it needs the{' '}
                    <Code>repo</Code> scope.)
                  </p>
                </div>
              </div>

              <div className="help-step">
                <div className="help-step-num">3</div>
                <div>
                  <h3>Put the token in the server&apos;s environment</h3>
                  <p>
                    The token goes on the machine running this server, as an environment variable — never into this
                    app&apos;s UI, and never into the repo URL. Open <Code>backend/.env</Code> and add a line. You pick
                    the name; use something that says what it&apos;s for:
                  </p>
                  <pre className="help-code">
                    <span className="comment"># backend/.env</span>
                    {'\n'}GITHUB_PUSH_TOKEN=github_pat_xxxxxxxxxxxxxxxxxxxx
                  </pre>
                  <p>
                    <strong>Restart the backend.</strong> Environment variables are read once at startup, so a token
                    added while the server is running is invisible to it — and the connect form in step 4 will reject
                    the name as unset.
                  </p>
                  <p>
                    Pushing to several repos with different tokens? Add one line per token, each with its own name (
                    <Code>GITHUB_PUSH_TOKEN_ACME</Code>, <Code>GITHUB_PUSH_TOKEN_BETA</Code>), and point each project
                    at the name it should use.
                  </p>
                </div>
              </div>

              <div className="help-step">
                <div className="help-step-num">4</div>
                <div>
                  <h3>Fill in the Git remote panel</h3>
                  <p>
                    Open the project, find <strong>Git remote</strong>, and click{' '}
                    <strong>Connect a git remote</strong>:
                  </p>
                  <div className="help-table-wrap" style={{ marginBottom: 'var(--space-3)' }}>
                    <table className="help-table">
                      <thead>
                        <tr>
                          <th>Field</th>
                          <th>What to enter</th>
                        </tr>
                      </thead>
                      <tbody>
                        <tr>
                          <td>Remote URL</td>
                          <td>
                            The HTTPS URL from step 1, with no token in it. A URL containing a token is rejected —
                            that&apos;s what the token env var field exists to avoid.
                          </td>
                        </tr>
                        <tr>
                          <td>Branch</td>
                          <td>
                            Leave blank unless you want a specific one. Blank resolves to the project&apos;s current
                            branch, or, if it has no commits yet, whatever the GitHub repo&apos;s default branch is —
                            so a <Code>master</Code> repo keeps working.
                          </td>
                        </tr>
                        <tr>
                          <td>Remote name</td>
                          <td>
                            Leave blank for <Code>origin</Code>. Only change it if the project&apos;s repo already uses{' '}
                            <Code>origin</Code> for something else.
                          </td>
                        </tr>
                        <tr>
                          <td>Token env var name</td>
                          <td>
                            The <strong>name</strong> you chose in step 3 — <Code>GITHUB_PUSH_TOKEN</Code> — not the
                            token itself. Leave blank for a public repo you only ever read, or for SSH remotes.
                          </td>
                        </tr>
                        <tr>
                          <td>Auto-push when a loop completes</td>
                          <td>
                            Tick it to publish after every finished loop. You can change this later without
                            reconnecting.
                          </td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                  <p>
                    Saving checks two things before it stores anything: that the named environment variable actually
                    exists on the server, and that the repo answers with those credentials. If either fails you get the
                    reason and nothing is saved — fix it and save again.
                  </p>
                </div>
              </div>

              <div className="help-step">
                <div className="help-step-num">5</div>
                <div>
                  <h3>Publish for the first time</h3>
                  <p>
                    If the GitHub repo already has commits and this project hasn&apos;t written any code yet, click{' '}
                    <strong>Adopt remote history</strong> — it pulls that history down so Claude builds on the existing
                    codebase instead of on an empty folder. Adopt only works while the project has no commits of its
                    own.
                  </p>
                  <p>
                    Otherwise click <strong>Push now</strong>. The panel then shows the branch, the short commit hash,
                    and how long ago the last push happened.
                  </p>
                </div>
              </div>
            </div>

            <p className="callout-info" style={{ marginTop: 'var(--space-4)' }}>
              Creating a new project? The <strong>New project</strong> form takes a remote URL directly, which is handy
              for a public repo. It has no token field, so for a private repo create the project first, then connect
              from its Git remote panel as above.
            </p>
          </section>

          <section className="help-section" id="tokens">
            <h2>Where the token lives — and where it never goes</h2>
            <p>
              This app stores the <em>name</em> of an environment variable, and reads the secret from the server&apos;s
              environment at the moment it runs a push. That indirection is the whole point: your project files, and
              anything you might share from them, stay free of credentials.
            </p>
            <div className="card help-split">
              <div className="help-split-col keeps">
                <h4>Stored on disk</h4>
                <ul style={{ marginBottom: 0 }}>
                  <li>The repo URL, with no credentials in it</li>
                  <li>The branch and remote name</li>
                  <li>
                    The token variable&apos;s <strong>name</strong>, e.g. <Code>GITHUB_PUSH_TOKEN</Code>
                  </li>
                  <li>Whether auto-push is on, and how the last push went</li>
                </ul>
              </div>
              <div className="help-split-col never">
                <h4>Never stored, never shown</h4>
                <ul style={{ marginBottom: 0 }}>
                  <li>The token value itself</li>
                  <li>
                    Any <Code>https://token@github.com/...</Code> URL — one is built in memory per push and discarded
                  </li>
                  <li>
                    Credentials in the project&apos;s <Code>.git/config</Code>
                  </li>
                  <li>Secrets in error messages, logs, or the live event stream — these are masked before display</li>
                </ul>
              </div>
            </div>
            <p style={{ marginTop: 'var(--space-3)' }}>
              This is also why the connect form rejects a URL with a token baked into it, in any of its usual
              disguises: <Code>https://ghp_xxx@github.com/...</Code>, a <Code>?token=</Code> query parameter, or a
              recognisable token prefix anywhere in the string. Use the token env var field instead.
            </p>
            <p>
              To rotate a token: replace the value in <Code>backend/.env</Code>, restart the server, and carry on. The
              variable name in the project&apos;s settings doesn&apos;t change, so there&apos;s nothing to reconnect.
            </p>
          </section>

          <section className="help-section" id="publishing">
            <h2>Publishing your code</h2>
            <ul>
              <li>
                <strong>Push now</strong> publishes the committed history. Uncommitted work in progress isn&apos;t
                included — the panel flags a <strong>Dirty working tree</strong> when there is any.
              </li>
              <li>
                <strong>Auto-push</strong> runs when a loop completes and never blocks the pipeline: if the push fails,
                the loop still finished. So &ldquo;the loop closed&rdquo; doesn&apos;t mean &ldquo;the code reached
                GitHub&rdquo; — the panel&apos;s last-push line is what tells you that.
              </li>
              <li>
                <strong>Refresh</strong> contacts the remote and updates how many commits you&apos;re ahead or behind.
              </li>
              <li>
                <strong>Force push anyway</strong> appears only after a push is rejected for conflicting with the
                remote. It overwrites the remote branch and permanently discards any commits there that aren&apos;t
                here. Use it when you know the remote copy is safe to lose, not as a way past an error.
              </li>
              <li>
                <strong>Detach</strong> forgets the remote settings. It deletes nothing on GitHub, and everything
                already pushed stays there.
              </li>
            </ul>
          </section>

          <section className="help-section" id="troubleshooting">
            <h2>When a push fails</h2>
            <p>The message on the panel maps to a specific cause. Find yours:</p>
            <div className="help-table-wrap">
              <table className="help-table">
                <thead>
                  <tr>
                    <th>What you see</th>
                    <th>What it means, and the fix</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td>Environment variable … is not set</td>
                    <td>
                      The server has no variable by that name. Check the spelling against{' '}
                      <Code>backend/.env</Code> — and confirm you restarted the server after adding the line.
                    </td>
                  </tr>
                  <tr>
                    <td>Remote URL must not embed credentials</td>
                    <td>
                      The URL has a token or <Code>user:pass@</Code> in it. Strip it back to a plain{' '}
                      <Code>https://github.com/org/repo.git</Code> and name your token variable in the token field.
                    </td>
                  </tr>
                  <tr>
                    <td>tokenEnvVar requires an https:// remote URL</td>
                    <td>
                      You paired a token with an SSH remote, where it can&apos;t be used. Either switch the URL to
                      HTTPS or clear the token field and use an SSH key.
                    </td>
                  </tr>
                  <tr>
                    <td>Remote is unreachable / repository not found</td>
                    <td>
                      Wrong URL, repo not created yet, or the token can&apos;t see it. For a private repo, a token
                      without access to it looks exactly like a missing repo.
                    </td>
                  </tr>
                  <tr>
                    <td>Authentication failed / permission denied</td>
                    <td>
                      The token is expired, revoked, or missing <Code>Contents: Read and write</Code> for this repo.
                      Issue a new one (step 2), update the value in <Code>backend/.env</Code>, restart.
                    </td>
                  </tr>
                  <tr>
                    <td>Rejected — non-fast-forward</td>
                    <td>
                      GitHub has commits this project doesn&apos;t. Usually someone pushed to the repo directly, or it
                      was created with a README. Either start from that history (a fresh project + Adopt remote
                      history) or, if the remote copy is expendable, force push.
                    </td>
                  </tr>
                  <tr>
                    <td>No commits / src refspec does not match</td>
                    <td>
                      The project hasn&apos;t written any code yet — there&apos;s nothing to publish. Run a loop
                      through Implementation first.
                    </td>
                  </tr>
                  <tr>
                    <td>Timed out</td>
                    <td>
                      The remote didn&apos;t answer in time. Check network access from the server; if the repo is
                      genuinely large and slow, raise <Code>GIT_PUSH_TIMEOUT_MS</Code>.
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </section>

          <section className="help-section" id="loop-start-sync">
            <h2>When a loop won&apos;t start</h2>
            <p>
              Starting a loop first brings the project&apos;s code level with the repo it publishes to. That check
              exists because publishing used to be one-way: the pipeline pushed at the end of every loop but never
              pulled, so the moment you committed to the repo from anywhere else, the project was permanently behind
              and its next push was guaranteed to be rejected &mdash; and you only found out <em>after</em> a whole
              loop had been planned, designed, implemented and paid for.
            </p>
            <p>Now that happens at the start, before anything is spent. Most of the time you will never see it:</p>
            <div className="help-table-wrap">
              <table className="help-table">
                <thead>
                  <tr>
                    <th>State</th>
                    <th>What happens</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td>No repo connected</td>
                    <td>Nothing to check. The loop starts as before.</td>
                  </tr>
                  <tr>
                    <td>Already level</td>
                    <td>The loop starts.</td>
                  </tr>
                  <tr>
                    <td>Behind</td>
                    <td>The project fast-forwards onto the newer commits, then the loop starts.</td>
                  </tr>
                  <tr>
                    <td>Ahead</td>
                    <td>
                      The unpublished commits are pushed, then the loop starts. This also quietly repairs a previous
                      loop whose close-of-loop push failed or timed out.
                    </td>
                  </tr>
                  <tr>
                    <td>Behind, with uncommitted changes</td>
                    <td>
                      <strong>Blocked.</strong> Fast-forwarding would have to write over work in progress. Commit it
                      or discard it, then start the loop again.
                    </td>
                  </tr>
                  <tr>
                    <td>Diverged &mdash; both sides have new commits</td>
                    <td>
                      <strong>Blocked.</strong> Merging, rebasing or resetting here would rewrite somebody&apos;s
                      history without being asked, so this app never does it automatically. Reconcile the two by hand
                      in a terminal, or disconnect the repo.
                    </td>
                  </tr>
                  <tr>
                    <td>Unreachable, unauthorised, or timed out</td>
                    <td>
                      <strong>Blocked</strong>, for the same reason: a loop that starts here is one whose output
                      can&apos;t be published. See <a href="#troubleshooting">When a push fails</a> &mdash; the causes
                      are identical.
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
            <p className="muted">
              There is no setting to switch this off, deliberately &mdash; a check you can waive is one that gets
              waived at exactly the wrong moment. If you want a project to run with no repo attached, disconnect it
              on the Git remote panel. And note the check runs at loop <em>start</em>: committing to the repo from
              elsewhere while a loop is mid-flight can still diverge it, because nothing can move the project&apos;s
              code while a stage owns it.
            </p>
          </section>

          <section className="help-section" id="ssh">
            <h2>Using SSH instead of a token</h2>
            <p>
              If the server already has an SSH key that GitHub accepts, use an SSH URL and leave the token field empty
              — authentication is then handled entirely by that key:
            </p>
            <pre className="help-code">git@github.com:your-org/your-repo.git</pre>
            <p>
              A token and an SSH URL can&apos;t be combined; the form rejects that pairing rather than silently
              ignoring the token. Note that the key must work without a passphrase prompt, since pushes here run
              unattended.
            </p>
          </section>

          <section className="help-section" id="server-settings">
            <h2>Server settings</h2>
            <p>
              These live in <Code>backend/.env</Code> and apply to every project. Changing them needs a server restart.
            </p>
            <div className="help-table-wrap">
              <table className="help-table">
                <thead>
                  <tr>
                    <th>Setting</th>
                    <th>Default</th>
                    <th>Effect</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td>
                      <span className="mono">AUTO_PUSH_ENABLED</span>
                    </td>
                    <td>
                      <span className="mono">true</span>
                    </td>
                    <td>
                      A master switch for auto-push. Set it to <Code>false</Code> and no project auto-pushes,
                      regardless of its own setting. Push now still works.
                    </td>
                  </tr>
                  <tr>
                    <td>
                      <span className="mono">GIT_PUSH_TIMEOUT_MS</span>
                    </td>
                    <td>
                      <span className="mono">30000</span>
                    </td>
                    <td>
                      How long any single network git operation may take before it&apos;s abandoned. Keeps an
                      unresponsive remote from hanging a loop.
                    </td>
                  </tr>
                  <tr>
                    <td>
                      <span className="mono">GITHUB_PUSH_TOKEN</span>
                    </td>
                    <td>—</td>
                    <td>
                      Your token, under whatever name you chose in step 3. Add as many as you have repos; each project
                      names the one it uses.
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </section>

          <section className="help-section" id="updating">
            <h2>Updating this app</h2>
            <p>
              This server runs from a git checkout of its own source, and watches that checkout for changes. When new
              commits appear on the branch it tracks, an <strong>Update available</strong> pill appears in the header;
              the <Link to="/update">Update page</Link> shows what they change and offers to install them.
            </p>

            <h3>What pressing Update actually does</h3>
            <ol>
              <li>
                <strong>Checks the preconditions.</strong> Anything that would make updating unsafe stops it here, with
                the reason on the page. Nothing is touched.
              </li>
              <li>
                <strong>Verifies the new code somewhere else first.</strong> The incoming commit is checked out into a
                throwaway copy, and the type-check and frontend build run <em>there</em>. If either fails you get the
                output, and this server keeps running exactly the code it was already running.
              </li>
              <li>
                <strong>Installs dependencies, if the update changes any.</strong> This happens before the switch, not
                after, so the server never restarts into code whose dependencies aren&apos;t on disk yet.
              </li>
              <li>
                <strong>Fast-forwards, and restarts.</strong> Only now does the checkout move. The server reloads
                itself; the page waits for it and then reports the outcome. Nothing that can fail happens after this
                point.
              </li>
            </ol>
            <p className="callout-info">
              The update is always a <strong>fast-forward</strong> — this app will never merge, rebase, or force
              anything in your checkout.
            </p>

            <h3>Why an update can be blocked</h3>
            <ul>
              <li>
                <strong>Uncommitted changes</strong> in the server&apos;s checkout. Updating moves that repository, and
                loose edits there would be at risk. Commit or stash them on the server.
              </li>
              <li>
                <strong>Diverged history</strong> — the checkout has commits the update source doesn&apos;t, and vice
                versa. There is no automatic answer to that, and any guess here would rewrite someone&apos;s work.
                Reconcile it by hand on the server; this app will not.
              </li>
              <li>
                <strong>A Claude stage is running.</strong> An update restarts the server, which kills the stage&apos;s
                subprocess — it would come back needing a manual Resume. Wait for it to reach a review gate.
              </li>
            </ul>

            <h3>Patch notes</h3>
            <p>
              The summary on the update page is written by Claude from the incoming commit messages, using the same
              small model as the repo watcher, and it&apos;s cached so opening the page twice costs nothing. If that
              call isn&apos;t available or fails, you get the raw commit list instead — the update itself is never
              blocked by it.
            </p>

            <div className="help-table-wrap">
              <table className="help-table">
                <thead>
                  <tr>
                    <th>Setting</th>
                    <th>Default</th>
                    <th>What it does</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td>
                      <span className="mono">MIRROR_REPO_PATH</span>
                    </td>
                    <td>—</td>
                    <td>
                      Absolute path to the checkout this server runs from. Unset means no update source, and the
                      feature is off.
                    </td>
                  </tr>
                  <tr>
                    <td>
                      <span className="mono">MIRROR_BRANCH</span>
                    </td>
                    <td>
                      <span className="mono">master</span>
                    </td>
                    <td>The branch updates are taken from.</td>
                  </tr>
                  <tr>
                    <td>
                      <span className="mono">UPDATE_ENABLED</span>
                    </td>
                    <td>
                      <span className="mono">true</span>
                    </td>
                    <td>Master switch. Set it to <Code>false</Code> to hide the pill and refuse every update.</td>
                  </tr>
                  <tr>
                    <td>
                      <span className="mono">UPDATE_VERIFY_COMMANDS</span>
                    </td>
                    <td>backend type-check + frontend build + frontend tests</td>
                    <td>
                      Comma-separated commands that must all pass in the throwaway copy before the switch — so a failing
                      frontend test blocks an update just as a broken build does. Emptying it removes the safety net
                      entirely.
                    </td>
                  </tr>
                  <tr>
                    <td>
                      <span className="mono">UPDATE_VERIFY_TIMEOUT_MS</span>
                    </td>
                    <td>
                      <span className="mono">600000</span>
                    </td>
                    <td>How long verification may take before it&apos;s abandoned and the update refused.</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </section>

          <section className="help-section" id="retention">
            <h2>Artifact retention</h2>
            <p>
              Every loop leaves a <span className="mono">loops/loop-NNNN/</span> directory — its plan, staged agent
              team, diffs, and reports — and a growing entry in the project&apos;s session index. A long-lived project
              would carry that forever, so once a project has more finished loops than the configured window, the
              oldest ones are removed automatically each time a loop closes. It&apos;s conservative by default: only
              loop-count is considered (not age or size), and the two most recent loops are never touched no matter
              how the window is configured.
            </p>

            <h3>What gets pruned, and what never does</h3>
            <ul>
              <li>
                <strong>Pruned:</strong> the <span className="mono">loops/loop-NNNN/</span> directory for any loop
                past the keep window, and its entries in <span className="mono">claude-sessions/session-index.json</span>.
                Only the currently active loop&apos;s session is ever resumable, so removing an older loop&apos;s
                session entries never breaks Resume.
              </li>
              <li>
                <strong>Never pruned:</strong> the two most recent loops (Planning looks back exactly one loop when
                assembling context for the next one), <span className="mono">pipeline/history.jsonl</span> and{' '}
                <span className="mono">pipeline/state.json</span> (the pipeline&apos;s source of truth), and{' '}
                <span className="mono">knowledge/</span> (the durable, already-distilled learnings — not loop-scoped
                storage in the first place).
              </li>
              <li>
                <strong>Left alone on purpose:</strong> the Claude Agent SDK&apos;s own transcripts under{' '}
                <span className="mono">~/.claude/projects/</span>. Their directory names come from a private SDK
                slugging rule this app doesn&apos;t reimplement, the same reason project deletion doesn&apos;t touch
                them either.
              </li>
            </ul>

            <p>
              The project page&apos;s <strong>Artifact retention</strong> panel shows what the next automatic prune
              would remove before it happens, and a <strong>Prune now</strong> button to run it early — both call the
              same read-only planning step, so the preview can never drift from what pruning actually does.
            </p>

            <p className="callout-info">
              Deleting is not reversible here. The default window (20 loops) is deliberately well short of the point
              a project starts to feel the weight of old artifacts, and it&apos;s a single server-wide setting — there
              is no per-project override in this version.
            </p>

            <div className="help-table-wrap">
              <table className="help-table">
                <thead>
                  <tr>
                    <th>Setting</th>
                    <th>Default</th>
                    <th>What it does</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td>
                      <span className="mono">RETENTION_ENABLED</span>
                    </td>
                    <td>
                      <span className="mono">true</span>
                    </td>
                    <td>
                      Kill switch for the <em>automatic</em> loop-close prune only. The preview and manual{' '}
                      <span className="mono">Prune now</span> action work regardless.
                    </td>
                  </tr>
                  <tr>
                    <td>
                      <span className="mono">RETENTION_KEEP_LOOPS</span>
                    </td>
                    <td>
                      <span className="mono">20</span>
                    </td>
                    <td>
                      How many of the most recent loops to keep. Always clamped to at least 2, however this is set.
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </section>

          <section className="help-section" id="bug-reports">
            <h2>Bug reports</h2>
            <p>
              The ideation inbox splits into two tabs: <strong>Features</strong> (free-form ideas, exactly as
              before) and <strong>Bugs</strong>. A bug report is a separate kind of ideation entry — a fixed
              title / &ldquo;What&apos;s the bug?&rdquo; / &ldquo;What triggered it?&rdquo; shape instead of
              free-form Markdown — but it is still just an entry in the same inbox: it can be edited, archived,
              or promoted exactly the way a feature idea can, and it shows up next to feature entries&apos; badges
              (&ldquo;You&rdquo;, &ldquo;From repo scan&rdquo;) with its own — &ldquo;Found by Bug Hunt&rdquo; for
              ones the scanner below found.
            </p>
            <p>
              You can also start a bug report from the <Link to="/submit">Submit</Link> page — a{' '}
              <strong>Feature / Bug</strong> toggle at the top switches the form&apos;s fields. Unlike a feature,
              a bug report from that page only offers <strong>Add to bug inbox</strong>: there is no immediate
              &ldquo;fix it now&rdquo; equivalent to a feature&apos;s <strong>Build it now</strong>. Every bug
              report lands in the inbox first and is promoted from there when you&apos;re ready.
            </p>
            <p className="callout-info">
              <strong>There is no separate &ldquo;quick fix&rdquo; stage.</strong> Promoting a bug report starts a
              loop exactly the way promoting a feature idea does — Planning, Agent Design, Implementation, Bug
              Fix, with your review at each gate. The only difference bug-vs-feature makes is what Planning is
              told the loop is for.
            </p>
          </section>

          <section className="help-section" id="bug-hunt">
            <h2>Bug Hunt</h2>
            <p>
              The repo watcher already scans automatically after every Implementation and Bug Fix, looking at
              what changed since the last scan and proposing follow-up feature ideas. <strong>Bug Hunt</strong>{' '}
              is a separate, on-demand scan: instead of looking at a commit delta, it reads the whole repository
              looking specifically for bugs, and it only ever runs when you ask for it — from the{' '}
              <strong>Bug Hunt</strong> button on the ideation inbox&apos;s Bugs tab.
            </p>
            <p>
              A finished hunt drops each finding into the inbox as its own bug report (<code className="help-inline">source: bug_hunt</code>),
              ready to review, edit, or promote like any other entry. The Bugs tab shows a{' '}
              <strong>Last hunt</strong> line — how many bugs the most recent run found, and when — so you can
              tell at a glance whether it&apos;s worth running again.
            </p>
            <p className="muted">
              Like the commit-delta scan, a hunt that&apos;s already running for a project refuses a second
              concurrent request rather than queuing one, and the button disables itself while a run is in
              flight.
            </p>
          </section>

          <section className="help-section" id="scheduling">
            <h2>Scheduling a stage</h2>
            <p>
              Approving a review normally starts the next stage straight away. Scheduling lets you say{' '}
              <em>yes, but not yet</em> — the decision is recorded now and only the <strong>start</strong> waits.
              It&apos;s the answer to &ldquo;this plan is good, but I don&apos;t want to burn my rate limit at
              4pm.&rdquo;
            </p>
            <p>
              The same picker also appears on the Submit page, next to <strong>Build it now</strong> — so a brand
              new loop&apos;s Planning stage can be deferred too, not just the stages after a review gate. The
              ideation inbox&apos;s <strong>Start loop</strong> button offers it too, for the same reason.
            </p>

            <h3>What gets deferred, and what doesn&apos;t</h3>
            <p>
              Only the moment the next stage begins. Everything your decision <em>means</em> has already happened by
              the time the task is created:
            </p>
            <ul>
              <li>the review is written down, so the gate is closed and won&apos;t ask you again;</li>
              <li>edits you made to a plan are saved over the original;</li>
              <li>
                approving an agent team <strong>promotes and commits it</strong> into the project&apos;s repo;
              </li>
              <li>
                rejecting an implementation <strong>rewinds the code</strong> back to where the stage started.
              </li>
            </ul>
            <p className="callout-info">
              So scheduling is never a way to &ldquo;undo later&rdquo;. If you are not sure about a decision,
              don&apos;t make it yet — scheduling commits to the decision and delays only the spending.
            </p>

            <h3>The three triggers</h3>
            <ul>
              <li>
                <strong>At the next 5-hour reset</strong> — when the short rate-limit window rolls over. The usual
                choice when you&apos;ve been working hard and want the next stage to start with a full budget.
              </li>
              <li>
                <strong>At the next weekly reset</strong> — the longer window. On smaller plans this is often the one
                actually holding you back.
              </li>
              <li>
                <strong>At a specific time</strong> — an exact moment you pick. Must be in the future.
              </li>
            </ul>

            <h3>Why a scheduled task always fires</h3>
            <p>
              Whichever trigger you pick, the task is pinned to <strong>one exact start time, worked out the moment
              you schedule it</strong> and never revised afterwards. For a reset trigger that is when the usage window
              is currently due to roll over; the panel shows it as <em>&ldquo;starts …&rdquo;</em>. Pinning it is what
              makes the task reliable: a start time that were re-read on every check would keep moving out of reach,
              because the moment a window resets, the reading jumps forward to the <em>next</em> reset.
            </p>
            <p>
              The reset readings come from an experimental API that can go away without warning, so the start time is
              also capped by a plain deadline — the window&apos;s normal length plus a small buffer. With no usage
              reading available at all, that deadline simply becomes the start time, and the task still runs. It may
              run somewhat later than the true reset, but it will never sit there waiting for a signal that isn&apos;t
              coming.
            </p>
            <p>
              A task scheduled <em>because</em> your usage was already high can also start <strong>early</strong>, as
              soon as that window drops back to normal. One you scheduled while usage was fine waits for its start
              time and nothing else — you asked to defer, so it defers.
            </p>
            <p>
              One limit on catching up: if the server was off when a task came due, it starts as soon as the server is
              back. But a task more than a day overdue is <strong>dropped rather than started</strong>, and recorded as
              a failed run. Work you queued that long ago deserves a fresh decision rather than starting on its own.
            </p>

            <h3>One task per project</h3>
            <p>
              A project holds at most one scheduled task. Scheduling again <strong>replaces</strong> the previous one
              without asking — there is no queue of pending work, and no way to stack two stages up. If a task fires
              and you have since started that stage by hand, or made a newer decision that supersedes it, the task is
              quietly discarded rather than starting something twice.
            </p>

            <h3>Seeing and cancelling</h3>
            <p>
              The <strong>Scheduled</strong> page lists every project&apos;s pending task, and each project&apos;s
              dashboard shows its own. Cancelling doesn&apos;t undo the decision behind it — it only means the stage
              stops waiting for a clock and waits for you instead, ready to start whenever you press Start.
            </p>
            <p className="callout-info">
              &ldquo;Last run&rdquo; is still just the most recent attempt, but each page now also lists a short
              &ldquo;Recent runs&rdquo; history below it. There is no way yet to see anything further back in the GUI.
            </p>

            <div className="help-table-wrap">
              <table className="help-table">
                <thead>
                  <tr>
                    <th>Setting</th>
                    <th>Default</th>
                    <th>What it does</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td>
                      <span className="mono">SCHEDULER_ENABLED</span>
                    </td>
                    <td>
                      <span className="mono">true</span>
                    </td>
                    <td>
                      Kill switch for the background timer only. Tasks can still be created and cancelled, but with
                      this off <strong>nothing ever fires</strong> — the schedule pages say so at the top.
                    </td>
                  </tr>
                  <tr>
                    <td>
                      <span className="mono">SCHEDULER_POLL_INTERVAL_MS</span>
                    </td>
                    <td>
                      <span className="mono">60000</span>
                    </td>
                    <td>
                      How often due tasks are checked. A task can start up to this long after its trigger — a minute
                      by default.
                    </td>
                  </tr>
                  <tr>
                    <td>
                      <span className="mono">SCHEDULER_FALLBACK_BUFFER_MS</span>
                    </td>
                    <td>
                      <span className="mono">900000</span>
                    </td>
                    <td>
                      Grace period added to the deadline described above, so a task doesn&apos;t fire early on a usage
                      reading that is slightly off. 15 minutes by default.
                    </td>
                  </tr>
                  <tr>
                    <td>
                      <span className="mono">AUTO_ADVANCE</span>
                    </td>
                    <td>
                      <span className="mono">true</span>
                    </td>
                    <td>
                      Whether an un-scheduled decision starts the next stage immediately. Scheduling works either way
                      — a scheduled task starts its stage even with this off.
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </section>

          <section className="help-section" id="usage">
            <h2>Usage limits and retries</h2>
            <p>
              Your Claude plan refills on two clocks — a 5-hour window and a weekly one — and this app can see how
              much of each you&apos;ve used. It uses that in three places, none of which will ever stop you doing
              something you insist on.
            </p>

            <h3>The warning before you start work</h3>
            <p>
              Starting a loop, starting a stage, or approving a review while usage is already high gets you a warning
              instead of an immediate start. A stage that runs into the limit half-way through is the worst outcome:
              the money is spent and there&apos;s no finished artifact to show for it. The warning offers three ways
              out:
            </p>
            <ul>
              <li>
                <strong>Proceed anyway</strong> — you have to tick the acknowledgement box first, so it can&apos;t
                happen on one stray click.
              </li>
              <li>
                <strong>Schedule for next reset</strong> — takes the decision now, starts the work later. See{' '}
                <a href="#scheduling">Scheduling a stage</a>.
              </li>
              <li>
                <strong>Cancel</strong> — leaves everything exactly as it was.
              </li>
            </ul>

            <h3>The suggestion after a run fails</h3>
            <p>
              If a stage fails while usage is high, the project dashboard offers a <strong>retry suggestion</strong> —
              a pre-filled proposal to re-run that stage after the window resets. It is only ever a suggestion:
              nothing is scheduled until you accept it, and accepting requires an explicit acknowledgement. Dismissing
              it leaves the stage failed and waiting for you.
            </p>
            <p>
              This matters because a rate-limited run doesn&apos;t always look like a failure. The underlying tool can
              fold a limit into an ordinary reply, so a stage can finish &ldquo;successfully&rdquo; without ever
              producing its artifact. The app treats a stage as done only when it files that artifact, which is what
              turns a silent non-result into a visible failure you can retry.
            </p>

            <h3>The usage meters</h3>
            <p>
              The bar at the top of the app shows both windows whenever the reading is available, and nothing at all
              when it isn&apos;t. Since there are no spending caps anywhere in the pipeline, those meters are the
              standing answer to &ldquo;is now a good time?&rdquo;
            </p>

            <p className="callout-info">
              The usage reading comes from an experimental interface that may change or disappear. When that happens
              the meters and warnings quietly stop appearing — but scheduled work still runs, because a scheduled task
              never depends on that reading to fire.
            </p>

            <div className="help-table-wrap">
              <table className="help-table">
                <thead>
                  <tr>
                    <th>Setting</th>
                    <th>Default</th>
                    <th>What it does</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td>
                      <span className="mono">USAGE_HIGH_UTILIZATION_PCT</span>
                    </td>
                    <td>
                      <span className="mono">90</span>
                    </td>
                    <td>Usage at or above this share of either window triggers the warning described above.</td>
                  </tr>
                  <tr>
                    <td>
                      <span className="mono">USAGE_BANNER_ENABLED</span>
                    </td>
                    <td>
                      <span className="mono">true</span>
                    </td>
                    <td>
                      Turns off the meters — and, because the warnings read the same signal, the high-usage warnings
                      with them.
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </section>

          <section className="help-section" id="autonomous-mode">
            <h2>Autonomous Mode</h2>
            <p>
              A per-loop opt-in that turns the pipeline unattended end to end: instead of stopping at every review
              gate for you to decide, the loop approves its own plan, its own agent team, and its own implementation,
              and finishes by opening a <strong>pull request</strong> instead of leaving committed work sitting on
              the branch you push to directly. It&apos;s the answer to &ldquo;I trust this loop, let it run&rdquo; —
              for the loops where that&apos;s true.
            </p>
            <p>
              Turn it on when you start a loop — the <strong>Autonomous mode</strong> checkbox next to{' '}
              <strong>Build it now</strong> on the Submit page, and next to <strong>Start loop</strong> on each
              idea in the ideation inbox. It&apos;s a decision per loop, not a project-wide setting: a project can
              run some loops attended and others unattended.
            </p>

            <h3>What actually happens at each gate</h3>
            <p>
              A gate is still reached exactly the way it always is — Planning, Agent Design and Implementation each
              run and stop at their review stage. The difference is what happens next: the app itself approves the
              gate on your behalf, a few seconds after it opens, the same way a human clicking{' '}
              <strong>Approve</strong> would. You can still act first — open the review page and decide manually,
              and your decision wins the race. This is best-effort, not a guarantee: the automatic approval runs in
              the background and there is a small window where both could happen close together, which the server
              already tolerates (the second decision on an already-decided gate is simply a no-op).
            </p>

            <h3>The one thing that pauses it</h3>
            <p>
              Before auto-approving a gate, the app checks the same plan-usage signal the{' '}
              <a href="#usage">high-usage warning</a> uses. If either window is at or above the usual threshold, the
              gate is <em>not</em> approved immediately — instead the approval is recorded and its next stage is
              deferred with a scheduled task, the same mechanism described in{' '}
              <a href="#scheduling">Scheduling a stage</a>, timed to the next window reset. Once that window rolls
              over, the deferred stage starts on its own. Nothing here waits for you to notice or act; that&apos;s
              the point of a pause that&apos;s meant to be unattended too.
            </p>

            <h3>Ending in a pull request, not a push</h3>
            <p>
              A normal loop&apos;s auto-push (if the project has one configured) publishes straight to the branch
              you push to. An autonomous loop instead commits its work to a new branch (
              <span className="mono">autonomous/&lt;loopId&gt;</span>) and opens a pull request against your
              configured branch — so a human still reviews the actual code change, just as a PR on GitHub rather
              than as a gate in this app. The PR link appears prominently on the project page when the loop that
              opened it just closed, and persists on the <strong>Git remote</strong> panel (next to the ordinary
              push status) and on that loop&apos;s own permanent record afterwards.
            </p>
            <p className="callout-info">
              <strong>This needs one more thing than a plain push does.</strong> Opening a pull request calls
              GitHub&apos;s API to create it, which needs a token scoped for that — not just the{' '}
              <Code>Contents: Read and write</Code> permission a push uses. For a fine-grained token, also grant{' '}
              <strong>Pull requests: Read and write</strong>; for a classic token, the <Code>repo</Code> scope
              already covers it. See <a href="#setup">Connect a project to GitHub</a> for where the token is
              configured. Without that scope (or without a token/auto-push configured at all, or on a remote that
              isn&apos;t github.com), the loop still closes — it just falls back to an ordinary push instead of a
              PR, and that fallback is recorded exactly like a failed PR attempt would be.
            </p>

            <h3>Turning it off</h3>
            <p>
              The project page shows an <strong>Autonomous</strong> badge and a <strong>Turn off autonomous
              mode</strong> control whenever the current loop has it on. Turning it off only affects gates from that
              point forward — a gate already auto-approved stays approved — and asks you to confirm, since it
              changes how the rest of a loop already in flight behaves.
            </p>

            <div className="help-table-wrap">
              <table className="help-table">
                <thead>
                  <tr>
                    <th>Setting</th>
                    <th>Default</th>
                    <th>What it does</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td>
                      <span className="mono">AUTONOMOUS_MODE_ENABLED</span>
                    </td>
                    <td>
                      <span className="mono">true</span>
                    </td>
                    <td>
                      Kill switch for the automatic gate-approval and automatic pull-request behavior only, exactly
                      like <span className="mono">SCHEDULER_ENABLED</span>. A loop can still be marked autonomous
                      with this off; nothing fires, and its gates wait for you like any other loop&apos;s.
                    </td>
                  </tr>
                  <tr>
                    <td>
                      <span className="mono">USAGE_HIGH_UTILIZATION_PCT</span>
                    </td>
                    <td>
                      <span className="mono">90</span>
                    </td>
                    <td>The same threshold the high-usage warning uses, reused here to decide when to pause.</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </section>

          <section className="help-section" id="model-selection">
            <h2>Choosing a model</h2>
            <p>
              Every loop lets you pick which Claude model runs its own pipeline stages — Planning, Agent Design,
              Implementation and Bug Fix — instead of always taking whatever your Claude CLI session&apos;s own
              default happens to be. You&apos;ll see the picker (<strong>Default</strong>, <strong>Haiku</strong>,{' '}
              <strong>Sonnet</strong>, <strong>Opus</strong>) next to the scheduling choice wherever a loop starts:
              the Submit page&apos;s <strong>Build it now</strong>, and each idea&apos;s <strong>Start loop</strong>{' '}
              control in the ideation inbox.
            </p>
            <p>
              <strong>Default</strong> leaves the choice alone — whatever your Claude CLI session&apos;s own default
              model is, exactly as if this picker didn&apos;t exist. Picking Haiku, Sonnet or Opus fixes that model
              for every stage of the loop you&apos;re about to start.
            </p>
            <p>
              <strong>This choice is fixed for the whole loop.</strong> Unlike Autonomous Mode, there is no later
              &ldquo;change it&rdquo; control once the loop has started — pick it before you click <strong>Build it
              now</strong> or <strong>Start loop</strong>, because there&apos;s nowhere to change it afterwards. The
              project page shows a <strong>Model:</strong> badge alongside Auto-advance and Autonomous whenever the
              current loop picked something other than Default.
            </p>
            <p>
              <strong>If a model isn&apos;t available on your account</strong>, the app refuses to start the loop or
              the stage outright — you get a message naming the models you can pick instead, and nothing is spent.
              The picker greys those options out ahead of time, so you normally see the refusal before you trigger
              it rather than after.
            </p>
            <p>
              That greying-out depends on the app being able to ask your Claude CLI which models your account has. If
              it can&apos;t (the check is switched off, the CLI answers with nothing, or the request fails), the
              picker simply shows all four options as normal and the choice is left to you — an unanswered check
              never takes an option away.
            </p>
            <p className="callout-info">
              This sets the model for the loop&apos;s own pipeline stages only — it is not the same as a model
              assigned to an individual promoted subagent in that loop&apos;s Agent Design output; a subagent whose
              own frontmatter says <span className="mono">model: inherit</span> will inherit this loop&apos;s picked
              model rather than the CLI&apos;s default.
            </p>
          </section>

          <section className="help-section" id="workspace">
            <h2>Where stages can write</h2>
            <p>
              Implementation and Bug Fix run with full permission to edit files and run commands, unattended. What
              keeps that safe is not asking permission per action — it&apos;s that they can only write inside the one
              directory that belongs to the project they&apos;re working on.
            </p>

            <h3>Why this needed enforcing</h3>
            <p>
              A project&apos;s working copy sits <em>inside</em> this app&apos;s own installation directory. That
              makes the app&apos;s own files only a short path away, and notes written for the agents are full of
              full-length paths pointing at them. Twice, an agent followed one of those paths and wrote perfectly good
              work into the wrong copy.
            </p>
            <p>
              Nothing failed visibly when that happened. The work was simply somewhere nobody was looking, and its
              presence there quietly blocked this app from updating itself — for about a day, before anyone noticed.
              So the boundary is now enforced rather than assumed: a file edit that lands outside the project&apos;s
              own directory is refused, and the agent is told where it may write instead.
            </p>

            <h3>The gap that&apos;s left on purpose</h3>
            <p>
              Only direct file edits are checked. A stage can also run shell commands, and those aren&apos;t
              inspected — reliably understanding what an arbitrary command is about to write is not something a check
              like this can honestly promise, and one that pretends to would be worse than a known gap.
            </p>
            <p>
              So there&apos;s a second, simpler safeguard: after every stage, the app looks at its own installation
              directory and reports anything that changed while the stage was running. It compares against how things
              looked when the stage started, so your own work-in-progress is never mistaken for an agent&apos;s.
            </p>
            <p>
              If it finds something you&apos;ll see a <strong>stray write detected</strong> notice naming the files.
              It only reports — it never edits or reverts anything, because by far the most likely explanation is that
              the files are <em>yours</em>.
            </p>

            <div className="help-table-wrap">
              <table className="help-table">
                <thead>
                  <tr>
                    <th>Setting</th>
                    <th>Default</th>
                    <th>What it does</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td>
                      <span className="mono">WORKSPACE_GUARD_ENABLED</span>
                    </td>
                    <td>
                      <span className="mono">true</span>
                    </td>
                    <td>
                      Turns off both the write restriction and the after-the-fact report. Leave it on unless you have
                      a specific reason not to.
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
