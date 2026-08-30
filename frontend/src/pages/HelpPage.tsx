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
];

function Code({ children }: { children: React.ReactNode }) {
  return <code className="help-inline">{children}</code>;
}

/**
 * In-app documentation. It covers the two things that can't be discovered from
 * the UI they belong to: attaching a GitHub remote to a project (a repo, a
 * token, and a server restart, all outside this app), and what actually happens
 * when you press Update — which touches the server's own checkout and so
 * deserves to be explained before it's trusted.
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
            Connecting a project to GitHub, and what to do when a push goes wrong.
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
                    <td>type-check + frontend build</td>
                    <td>
                      Comma-separated commands that must all pass in the throwaway copy before the switch. Emptying it
                      removes the safety net entirely.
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
        </div>
      </div>
    </div>
  );
}
