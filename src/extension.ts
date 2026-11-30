import * as vscode from 'vscode';
import * as fs from 'fs/promises';
import * as path from 'path';
import { applyEdits, modify, parse, ParseError } from 'jsonc-parser';

type DefinitionMap = Record<string, string>;

async function exists(file: string): Promise<boolean> {
  try { await fs.access(file); return true; } catch { return false; }
}

async function findProject(start: string): Promise<string | undefined> {
  let dir = start;
  while (true) {
    const projects = (await fs.readdir(dir, { withFileTypes: true }))
      .filter(e => e.isFile() && e.name.toLowerCase().endsWith('.uproject'));
    if (projects.length > 1) throw new Error(`Multiple .uproject files found in ${dir}; open a folder under a project with a single descriptor.`);
    if (projects.length === 1) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

function readObject(text: string, filename: string): Record<string, unknown> {
  const errors: ParseError[] = [];
  const value: unknown = parse(text, errors, { allowTrailingComma: true });
  if (errors.length || !value || typeof value !== 'object' || Array.isArray(value))
    throw new Error(`Cannot read ${filename} as a JSON object. Fix its syntax and run setup again.`);
  return value as Record<string, unknown>;
}

async function aliasesInAncestors(folder: string): Promise<Set<string>> {
  const names = new Set<string>();
  let dir = path.dirname(folder);
  while (true) {
    const file = path.join(dir, '.luaurc');
    if (await exists(file)) {
      const config = readObject(await fs.readFile(file, 'utf8'), file);
      const aliases = config.aliases;
      if (aliases && typeof aliases === 'object' && !Array.isArray(aliases))
        for (const key of Object.keys(aliases)) names.add(key.toLowerCase());
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return names;
}

function definitions(value: unknown): DefinitionMap {
  if (value === undefined) return {};
  if (Array.isArray(value)) {
    const result: DefinitionMap = {};
    for (const [i, item] of value.entries()) {
      if (typeof item !== 'string') throw new Error('The existing Luau definitionFiles array contains a non-string entry; correct it before running setup.');
      result[`existing-${i + 1}`] = item;
    }
    return result;
  }
  if (value && typeof value === 'object') {
    const result: DefinitionMap = {};
    for (const [key, item] of Object.entries(value)) {
      if (typeof item !== 'string') throw new Error('The existing Luau definitionFiles setting contains a non-string value; correct it before running setup.');
      result[key] = item;
    }
    return result;
  }
  throw new Error('The existing Luau definitionFiles setting is neither an object nor an array; correct it before running setup.');
}

async function setup(context: vscode.ExtensionContext): Promise<void> {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders?.length) throw new Error('Open an Unreal project folder or its Content folder, then run Mantle: Set Up Workspace again.');
  if (folders.length !== 1) throw new Error('Open the Unreal project or its Content folder in a single-folder window; Luau LSP settings apply to the whole workspace.');
  const folder = folders[0];
  if (folder.uri.scheme !== 'file') throw new Error('Open a local Unreal project folder to set up Mantle scripting.');
  const root = folder.uri.fsPath;
  const project = await findProject(root);
  if (!project) throw new Error('No .uproject file was found in the open folder or its ancestors. Open an Unreal project folder or its Content folder and try again.');

  const candidates = [
    { label: 'project ScriptTypes', dir: path.join(project, 'ScriptTypes') },
    { label: 'project MantleCore plugin', dir: path.join(project, 'Plugins', 'MantleCore', 'Resources', 'ScriptApi') },
    { label: 'bundled', dir: context.asAbsolutePath(path.join('resources', 'ScriptApi')) }
  ];
  let source: typeof candidates[number] | undefined;
  for (const candidate of candidates) {
    if (await exists(path.join(candidate.dir, 'mantle.d.luau'))) { source = candidate; break; }
  }
  if (!source) throw new Error('No Mantle API definitions were found. Generate ScriptTypes/mantle.d.luau in the project or reinstall the extension with its bundled ScriptApi files.');
  let version = 'unknown';
  const metadata = path.join(source.dir, 'mantle_api.json');
  if (await exists(metadata)) {
    try {
      const data = JSON.parse(await fs.readFile(metadata, 'utf8')) as { major?: unknown; minor?: unknown };
      if (typeof data.major === 'number' && typeof data.minor === 'number') version = `${data.major}.${data.minor}`;
    } catch { /* Definitions are still usable without readable metadata. */ }
  }

  const rcPath = path.join(root, '.luaurc');
  const originalRc = await exists(rcPath) ? await fs.readFile(rcPath, 'utf8') : '{}\n';
  let rcText = originalRc;
  const rc = readObject(rcText, rcPath);
  if (rc.aliases !== undefined && (!rc.aliases || typeof rc.aliases !== 'object' || Array.isArray(rc.aliases)))
    throw new Error(`${rcPath} has a non-object aliases value; correct it before running setup.`);
  const existing = new Set(Object.keys((rc.aliases ?? {}) as object).map(k => k.toLowerCase()));
  for (const alias of await aliasesInAncestors(root)) existing.add(alias);
  const conflicts: string[] = [];
  const packages = path.join(project, 'Content', 'Packages');
  if (await exists(packages)) {
    for (const entry of await fs.readdir(packages, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(entry.name) || !(await exists(path.join(packages, entry.name, 'Shared')))) continue;
      if (existing.has(entry.name.toLowerCase())) { conflicts.push(entry.name); continue; }
      let relative = path.relative(root, path.join(packages, entry.name, 'Shared')).replace(/\\/g, '/');
      if (!relative.startsWith('.')) relative = './' + relative;
      rcText = applyEdits(rcText, modify(rcText, ['aliases', entry.name], relative, { formattingOptions: { insertSpaces: true, tabSize: 2 } }));
    }
  }
  const settings = vscode.workspace.getConfiguration('luau-lsp');
  const originalDefinitions = settings.get<unknown>('types.definitionFiles');
  const defs = definitions(originalDefinitions);
  const definitionPath = path.join(source.dir, 'mantle.d.luau');
  const normalizeDefinition = (file: string): string => {
    const resolved = path.resolve(root, file);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  const previous = context.workspaceState.get<{ key: string; path: string }>('mantle.definition');
  if (previous && defs[previous.key] === previous.path) delete defs[previous.key];
  let ownedKey: string | undefined;
  if (!Object.values(defs).some(file => normalizeDefinition(file) === normalizeDefinition(definitionPath))) {
    ownedKey = 'mantle-platform';
    for (let suffix = 2; ownedKey in defs; suffix++) ownedKey = `mantle-platform-${suffix}`;
    defs[ownedKey] = definitionPath;
  }
  const platformChanged = settings.inspect<string>('platform.type')?.workspaceValue !== 'standard';
  const sourcemapChanged = settings.inspect<boolean>('sourcemap.enabled')?.workspaceValue !== false;
  const definitionsChanged = JSON.stringify(originalDefinitions) !== JSON.stringify(defs);
  const aliasesChanged = rcText !== originalRc;
  if (platformChanged) await settings.update('platform.type', 'standard', vscode.ConfigurationTarget.Workspace);
  if (sourcemapChanged) await settings.update('sourcemap.enabled', false, vscode.ConfigurationTarget.Workspace);
  if (definitionsChanged) await settings.update('types.definitionFiles', defs, vscode.ConfigurationTarget.Workspace);
  await context.workspaceState.update('mantle.definition', ownedKey ? { key: ownedKey, path: definitionPath } : undefined);
  if (aliasesChanged) await fs.writeFile(rcPath, rcText, 'utf8');
  if (platformChanged || sourcemapChanged || definitionsChanged || aliasesChanged) {
    try { await vscode.commands.executeCommand('luau-lsp.reloadServer'); }
    catch { void vscode.window.showWarningMessage('Mantle configuration was saved. Run Luau: Reload Language Server to apply it.'); }
  }
  const warning = conflicts.length ? ` Existing aliases preserved: ${conflicts.join(', ')}.` : '';
  void vscode.window.showInformationMessage(`Mantle workspace configured using ${source.label} definitions (API ${version}).${warning}`);
}

export function activate(context: vscode.ExtensionContext): void {
  context.subscriptions.push(vscode.commands.registerCommand('mantle.setupWorkspace', async () => {
    try { await setup(context); }
    catch (error) { void vscode.window.showErrorMessage(`Mantle setup: ${error instanceof Error ? error.message : String(error)}`); }
  }));
}
export function deactivate(): void { /* No persistent resources. */ }
