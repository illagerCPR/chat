#!/usr/bin/env node
/**
 * 由约定式提交生成中文分组的 Release note。
 *
 * 用法：node scripts/release-notes.mjs v0.6.0 [--out release-notes.md]
 *
 * - 上一个版本用 `git describe --tags --abbrev=0 <tag>^` 推断，没有则从仓库起点开始；
 * - 跳过 release 提交与合并提交；
 * - 若存在 `docs/release-notes/<tag>.md`，以它为准（适合手写升级说明），只补上 compare 链接。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const [tag, ...rest] = process.argv.slice(2)
if (!tag) {
  console.error('usage: node scripts/release-notes.mjs <tag> [--out file]')
  process.exit(1)
}
const outIndex = rest.indexOf('--out')
const outFile = outIndex >= 0 ? rest[outIndex + 1] : null

const git = (...args) =>
  execFileSync('git', args, {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    // 推断上一个 tag 时缺 tag 会抛错，stderr 不必打到流水线日志里
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim()

const repositoryUrl = () => {
  const remote = git('remote', 'get-url', 'origin')
  const match = remote.match(/github\.com[:/](?<owner>[^/]+)\/(?<repo>[^/.]+)(?:\.git)?$/)
  return match ? `https://github.com/${match.groups.owner}/${match.groups.repo}` : null
}

const previousTag = (() => {
  try {
    return git('describe', '--tags', '--abbrev=0', `${tag}^`)
  } catch {
    return null
  }
})()

const compareLink = (() => {
  const url = repositoryUrl()
  if (!url) {
    return null
  }
  return previousTag
    ? `${url}/compare/${previousTag}...${tag}`
    : `${url}/tree/${tag}`
})()

const override = path.join('docs', 'release-notes', `${tag}.md`)
if (existsSync(override)) {
  const body = readFileSync(override, 'utf8').trimEnd()
  const text = compareLink
    ? `${body}\n\n**完整提交**：${compareLink}\n`
    : `${body}\n`
  if (outFile) {
    writeFileSync(outFile, text)
  } else {
    process.stdout.write(text)
  }
  process.exit(0)
}

const range = previousTag ? `${previousTag}..${tag}` : tag
const raw = git(
  'log',
  '--no-merges',
  '--pretty=format:%s%x1f%b%x1e',
  range
)
const commits = raw
  .split('\x1e')
  .map((entry) => entry.replace(/^\n+/, ''))
  .filter((entry) => entry.trim() !== '')
  .map((entry) => {
    const [subject, body = ''] = entry.split('\x1f')
    return { subject: subject.trim(), body }
  })
  .filter(({ subject }) => subject !== '' && !/^chore: release\b/i.test(subject))
  .filter(({ subject }) => !/^Merge\b/.test(subject))

const TYPE_LABELS = {
  feat: '新功能',
  fix: '修复',
  perf: '性能',
  refactor: '重构',
  docs: '文档',
  test: '测试',
  build: '维护',
  ci: '维护',
  chore: '维护',
  style: '维护',
}
const ORDER = ['破坏性变更', '新功能', '修复', '性能', '重构', '文档', '测试', '维护']

const groups = new Map()
const add = (label, text) => {
  if (!groups.has(label)) {
    groups.set(label, [])
  }
  groups.get(label).push(text)
}

for (const { subject, body } of commits) {
  const parsed = subject.match(/^(?<type>[a-z]+)(?:\((?<scope>[^)]+)\))?(?<breaking>!)?:\s*(?<rest>.+)$/i)
  const breaking = /\bBREAKING[ -]CHANGE\b/.test(body) || (parsed?.groups?.breaking ?? '') !== ''
  if (breaking) {
    add('破坏性变更', parsed?.groups?.rest ?? subject)
    continue
  }
  if (!parsed) {
    add('维护', subject)
    continue
  }
  const type = parsed.groups.type.toLowerCase()
  const text = parsed.groups.scope
    ? `**${parsed.groups.scope}**：${parsed.groups.rest}`
    : parsed.groups.rest
  add(TYPE_LABELS[type] ?? '维护', text)
}

const sections = ORDER.filter((label) => groups.has(label)).map(
  (label) => `## ${label}\n\n${groups.get(label).map((line) => `- ${line}`).join('\n')}`
)
const body = sections.length > 0 ? sections.join('\n\n') : '本版本没有需要列出的提交。'
const text = `${body}\n\n**完整提交**：${compareLink ?? tag}\n`

if (outFile) {
  writeFileSync(outFile, text)
} else {
  process.stdout.write(text)
}
