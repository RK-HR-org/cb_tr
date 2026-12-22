import { readFileSync, readdirSync, statSync } from 'node:fs'
import { extname, join, relative } from 'node:path'
import { cwd, exit } from 'node:process'

const projectRoot = cwd()
const sourceRoot = join(projectRoot, 'src')
const sourceExtensions = new Set(['.ts', '.tsx', '.vue'])
const violations = []

function visit(directory) {
  for (const entry of readdirSync(directory)) {
    const path = join(directory, entry)
    if (statSync(path).isDirectory()) {
      visit(path)
      continue
    }
    if (!sourceExtensions.has(extname(path))) continue
    const source = readFileSync(path, 'utf8')
    if (/['"]@supabase\/supabase-js['"]/.test(source) || /\bcreateClient\s*\(/.test(source) || /\bsupabase\s*\.\s*(from|rpc|auth)\s*\(/.test(source)) {
      violations.push(relative(projectRoot, path))
    }
  }
}

visit(sourceRoot)

if (violations.length) {
  console.error('Frontend source must use the HTTP API instead of Supabase directly:')
  for (const file of violations) console.error(`- ${file}`)
  exit(1)
}

console.log('Architecture boundaries are valid.')
