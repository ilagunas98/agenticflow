import fs from 'node:fs/promises';
import simpleGit from 'simple-git';
import { startLoop } from '../src/orchestrator/orchestrator.js';
import * as paths from '../src/projects/paths.js';
import { createProject, projectExists } from '../src/projects/projectStore.js';

const TOY_NAME = 'Toy Todo App';
const TOY_DESCRIPTION =
  'A minimal CLI todo list app: add/list/complete/remove tasks stored in a local JSON file. ' +
  'Built as a throwaway fixture for exercising the pipeline end-to-end, not a real product.';

const TOY_IDEA = `# Idea: CLI todo list app

Build a small Node.js command-line tool for managing a personal todo list.

Requirements:
- \`todo add "<text>"\` appends a new task.
- \`todo list\` prints all tasks with an index and done/pending status.
- \`todo done <index>\` marks a task complete.
- \`todo remove <index>\` deletes a task.
- Tasks persist to a JSON file in the working directory between runs.
- No external dependencies beyond the Node.js standard library.
`;

async function main(): Promise<void> {
  const id = 'toy-todo-app';

  if (!(await projectExists(id))) {
    await createProject({ name: TOY_NAME, description: TOY_DESCRIPTION, techStack: 'Node.js CLI' });
    console.log(`Created project "${id}"`);
  } else {
    console.log(`Project "${id}" already exists, reusing it`);
  }

  const codeDir = paths.codeDir(id);
  const readmePath = `${codeDir}/README.md`;
  const readmeExists = await fs
    .access(readmePath)
    .then(() => true)
    .catch(() => false);

  if (!readmeExists) {
    await fs.writeFile(
      readmePath,
      `# ${TOY_NAME}\n\n${TOY_DESCRIPTION}\n\n(This repo is empty — the pipeline hasn't implemented anything yet.)\n`,
      'utf8',
    );
    const git = simpleGit(codeDir);
    await git.add('README.md');
    await git.commit('chore: seed toy project');
    console.log('Committed initial README.md to code/');
  }

  const state = await startLoop(id, { title: 'CLI todo list app', ideaMarkdown: TOY_IDEA }).catch((err) => {
    if (err instanceof Error && err.message.includes('already has an active loop')) {
      console.log('Project already has an active loop; not starting a new one.');
      return undefined;
    }
    throw err;
  });

  if (state) {
    console.log(`Loop started: ${state.currentLoopId}, stage=${state.currentStage}, status=${state.currentStatus}`);
  }

  console.log(`\nDone. Project id: ${id}`);
  console.log(`Next: POST /api/projects/${id}/stage/start to run the Planning stage.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
