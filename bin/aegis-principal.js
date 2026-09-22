#!/usr/bin/env node
// Advanced local provisioning only; never exposed as a Dashboard mutation.
import { administerPrincipal, governanceProjectBinding } from '../dist/operator-principal.js';
import { getAegisRoot, resolveProject } from '../dist/project-context.js';
import { mkdirSync } from 'node:fs';
const [action, subject, project] = process.argv.slice(2);
try {
  if (!['create','rotate','revoke','grant','ungrant'].includes(action) || !subject || (['grant','ungrant'].includes(action) && !project)) {
    throw new Error('Usage: node bin/aegis-principal.js create DISPLAY_NAME | rotate PRINCIPAL_ID | revoke PRINCIPAL_ID | grant PRINCIPAL_ID PROJECT_OR_CURRENT | ungrant PRINCIPAL_ID PROJECT_OR_CURRENT');
  }
  mkdirSync(getAegisRoot(), { recursive:true, mode:0o700 });
  const command=action==='create'?{action,display_name:subject}:{action,principal_id:subject,...(project?{project:governanceProjectBinding(resolveProject(project === "@current" ? {} : {project}))}:{})};
  process.stdout.write(JSON.stringify(administerPrincipal(command))+'\n');
} catch(error) { process.stderr.write((error.code||error.message)+'\n'); process.exitCode=1; }
