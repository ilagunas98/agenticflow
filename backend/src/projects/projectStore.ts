import fs from 'node:fs/promises';
import simpleGit from 'simple-git';
import { slugify } from '../utils/ids.js';
import { logger } from '../utils/logger.js';
import * as paths from './paths.js';
import { type Project, projectSchema } from './schemas.js';

export class ProjectNotFoundError extends Error {
  constructor(projectId: string) {
    super(`Project not found: ${projectId}`);
    this.name = 'ProjectNotFoundError';
  }
}

export class ProjectAlreadyExistsError extends Error {
  constructor(projectId: string) {
    super(`Project already exists: ${projectId}`);
    this.name = 'ProjectAlreadyExistsError';
  }
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

export async function createProject(input: {
  name: string;
  description: string;
  techStack?: string;
}): Promise<Project> {
  const id = slugify(input.name);
  if (await pathExists(paths.projectDir(id))) {
    throw new ProjectAlreadyExistsError(id);
  }

  const project: Project = {
    id,
    name: input.name,
    description: input.description,
    techStack: input.techStack,
    createdAt: new Date().toISOString(),
    currentLoop: 0,
    currentStage: 'IDEATION',
  };

  await fs.mkdir(paths.projectDir(id), { recursive: true });
  await fs.mkdir(paths.pipelineDir(id), { recursive: true });
  await fs.mkdir(paths.ideationDir(id), { recursive: true });
  await fs.mkdir(paths.loopsDir(id), { recursive: true });
  await fs.mkdir(paths.knowledgeDir(id), { recursive: true });
  await fs.mkdir(paths.codeDir(id), { recursive: true });
  await fs.mkdir(paths.watcherDir(id), { recursive: true });
  await fs.mkdir(paths.claudeSessionsDir(id), { recursive: true });

  await fs.writeFile(paths.projectJsonPath(id), JSON.stringify(project, null, 2), 'utf8');
  await fs.writeFile(
    paths.knowledgeJsonlPath(id),
    '',
    { flag: 'a' },
  );
  await fs.writeFile(
    paths.knowledgeIndexPath(id),
    '# Knowledge Index\n\nNo learnings recorded yet.\n',
    'utf8',
  );

  const git = simpleGit(paths.codeDir(id));
  await git.init();
  // Set a repo-local identity so commits work even when the host has no
  // global git user configured (e.g. a fresh server deployment).
  await git.addConfig('user.name', 'Claude Project Pipeline');
  await git.addConfig('user.email', 'pipeline@localhost');
  logger.info({ projectId: id }, 'project created');
  return project;
}

export async function getProject(projectId: string): Promise<Project> {
  if (!(await pathExists(paths.projectJsonPath(projectId)))) {
    throw new ProjectNotFoundError(projectId);
  }
  const raw = await fs.readFile(paths.projectJsonPath(projectId), 'utf8');
  return projectSchema.parse(JSON.parse(raw));
}

export async function saveProject(project: Project): Promise<void> {
  await fs.writeFile(paths.projectJsonPath(project.id), JSON.stringify(project, null, 2), 'utf8');
}

export async function listProjects(): Promise<Project[]> {
  const root = paths.projectsRoot();
  if (!(await pathExists(root))) return [];
  const entries = await fs.readdir(root, { withFileTypes: true });
  const projects: Project[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    try {
      projects.push(await getProject(entry.name));
    } catch (err) {
      logger.warn({ projectId: entry.name, err }, 'skipping unreadable project directory');
    }
  }
  return projects.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export async function projectExists(projectId: string): Promise<boolean> {
  return pathExists(paths.projectJsonPath(projectId));
}
