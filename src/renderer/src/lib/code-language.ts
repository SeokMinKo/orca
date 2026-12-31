import { css } from '@codemirror/lang-css'
import { html } from '@codemirror/lang-html'
import { javascript } from '@codemirror/lang-javascript'
import { json } from '@codemirror/lang-json'
import { markdown } from '@codemirror/lang-markdown'
import { python } from '@codemirror/lang-python'
import { rust } from '@codemirror/lang-rust'
import { LanguageSupport, StreamLanguage, type StreamParser } from '@codemirror/language'
import { classHighlighter, highlightCode } from '@lezer/highlight'

type Rules = {
  keywords: string
  atoms?: string
  line?: RegExp
  block?: [open: string, close: string]
  quotes?: string
  /** Quotes whose text may run over several lines. */
  long?: string[]
  /** A key at the start of a line, as in YAML. */
  key?: RegExp
  ignoreCase?: boolean
  variable?: RegExp
}
type State = { until: string | null; comment: boolean }

/** Colours words, texts and comments. Enough to read by; it knows no grammar. */
function simple({ keywords, atoms = 'true false null', line, block, quotes = `"'`, long = [], key, ignoreCase, variable }: Rules): StreamParser<State> {
  const words = (text: string): Set<string> => new Set(text.split(' '))
  const [known, constants] = [words(keywords), words(atoms)]
  const inside = (stream: Parameters<StreamParser<State>['token']>[0], state: State): string => {
    const end = state.until!
    while (!stream.eol()) {
      if (stream.match(end)) {
        state.until = null
        break
      }
      if (!state.comment && stream.peek() === '\\') stream.next()
      stream.next()
    }
    return state.comment ? 'comment' : 'string'
  }
  return {
    startState: () => ({ until: null, comment: false }),
    copyState: (state) => ({ ...state }),
    token(stream, state) {
      if (state.until) return inside(stream, state)
      if (stream.sol() && key && stream.match(key)) return 'propertyName'
      if (stream.eatSpace()) return null
      if (line && stream.match(line)) {
        stream.skipToEnd()
        return 'comment'
      }
      if (block && stream.match(block[0])) {
        Object.assign(state, { until: block[1], comment: true })
        return inside(stream, state)
      }
      const open = long.find((mark) => stream.match(mark))
      if (open) {
        Object.assign(state, { until: open, comment: false })
        return inside(stream, state)
      }
      if (variable && stream.match(variable)) return 'propertyName'
      if (stream.match(/^(0x[\da-f]+|\d[\d_]*(\.\d+)?(e[+-]?\d+)?)\w*/i)) return 'number'
      const quote = stream.peek()
      if (quote && quotes.includes(quote)) {
        stream.next()
        Object.assign(state, { until: quote, comment: false })
        const style = inside(stream, state)
        // A forgotten quote must not colour the rest of the file.
        state.until = null
        return style
      }
      const word = stream.match(/^[\p{L}_$][\p{L}\p{N}_$-]*/u, false) ? stream.match(/^[\p{L}_$][\p{L}\p{N}_$]*/u) : null
      if (word && word !== true) {
        const text = ignoreCase ? word[0].toLowerCase() : word[0]
        if (known.has(text)) return 'keyword'
        if (constants.has(text)) return 'atom'
        return /^[A-Z]/.test(word[0]) && !ignoreCase ? 'typeName' : null
      }
      stream.next()
      return null
    }
  }
}

const C_LIKE = { line: /^\/\//, block: ['/*', '*/'] as [string, string] }
const RULES: Record<string, Rules> = {
  go: { ...C_LIKE, long: ['`'], atoms: 'true false nil iota', keywords: 'break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var any bool byte error float32 float64 int int8 int16 int32 int64 rune string uint uint8 uint16 uint32 uint64' },
  java: { ...C_LIKE, long: ['"""'], variable: /^@\w+/, keywords: 'abstract assert boolean break byte case catch char class const continue default do double else enum extends final finally float for goto if implements import instanceof int interface long native new package private protected public record return sealed short static super switch synchronized this throw throws transient try var void volatile while yield' },
  kt: { ...C_LIKE, long: ['"""'], variable: /^@\w+/, keywords: 'abstract as break by catch class companion const continue data do else enum final finally for fun if import in init inline interface internal is it lateinit object open out override package private protected public return sealed super suspend this throw try typealias val var when where while' },
  cs: { ...C_LIKE, long: ['"""'], variable: /^#\w+/, keywords: 'abstract as async await base bool break byte case catch char class const continue decimal default delegate do double else enum event explicit extern finally fixed float for foreach get if implicit in int interface internal is lock long namespace new object operator out override params private protected public readonly record ref return sbyte sealed set short sizeof static string struct switch this throw try typeof uint ulong unsafe using var virtual void volatile when where while yield' },
  c: { ...C_LIKE, variable: /^#\s*\w+/, atoms: 'true false NULL nullptr', keywords: 'alignas auto bool break case catch char class const constexpr continue default delete do double else enum explicit extern final float for friend if inline int long mutable namespace new noexcept operator override private protected public register return short signed sizeof static struct switch template this throw try typedef typename union unsigned using virtual void volatile while' },
  swift: { ...C_LIKE, long: ['"""'], quotes: '"', variable: /^[@#]\w+/, atoms: 'true false nil', keywords: 'actor any as async await break case catch class continue default defer do else enum extension fallthrough final for func guard if import in init inout internal is lazy let mutating open override private protocol public repeat rethrows return self Self some static struct subscript super switch throw throws try typealias var weak where while' },
  dart: { ...C_LIKE, long: ['"""', "'''"], variable: /^@\w+/, keywords: 'abstract as assert async await break case catch class const continue default do dynamic else enum extends extension external factory final finally for get if implements import in is late library mixin new on operator part required rethrow return set static super switch this throw try typedef var void while with yield' },
  php: { line: /^(\/\/|#(?!\[))/, block: ['/*', '*/'], variable: /^\$\w+/, atoms: 'true false null', keywords: 'abstract and array as break case catch class clone const continue declare default do echo else elseif enum extends final finally fn for foreach function global if implements include instanceof interface isset match namespace new or private protected public readonly require require_once return static switch throw trait try unset use var while yield' },
  rb: { line: /^#/, variable: /^(@{1,2}\w+|:\w+)/, atoms: 'true false nil', keywords: 'alias and begin break case class def do else elsif end ensure extend for if in include loop module next not or private protected public raise redo require rescue retry return self super then undef unless until when while yield' },
  lua: { line: /^--(?!\[\[)/, block: ['--[[', ']]'], atoms: 'true false nil', keywords: 'and break do else elseif end for function goto if in local not or repeat return then until while' },
  sql: { line: /^--/, block: ['/*', '*/'], ignoreCase: true, keywords: 'add all alter and as asc begin between by case cascade check column commit constraint create cross database default delete desc distinct drop else end exists foreign from full group having if in index inner insert into is join key left like limit not on or order outer primary references returning right rollback select set table then transaction trigger union unique update using values view when where with' },
  sh: { line: /^#/, variable: /^\$(\{[^}]*\}|[\w@#?*!$-]+)/, atoms: 'true false', keywords: 'if then else elif fi for while until do done case esac in function return exit export local readonly set unset source alias cd echo printf read shift trap eval exec sudo' },
  ps1: { line: /^#(?!>)/, block: ['<#', '#>'], variable: /^\$(\{[^}]*\}|[\w:]+)/, ignoreCase: true, atoms: '', keywords: 'begin break catch class continue data do dynamicparam else elseif end enum exit filter finally for foreach from function if in param process return switch throw trap try until using while' },
  bat: { line: /^(rem\b|::)/i, variable: /^%[^%\s]*%?/, quotes: '"', ignoreCase: true, atoms: 'nul', keywords: 'call cd copy del do echo else endlocal equ errorlevel exist exit for geq goto gtr if in leq lss mkdir move neq not off on pause popd pushd rd ren rmdir set setlocal shift start title type' },
  yaml: { line: /^#/, key: /^\s*(- +)*("[^"]*"|'[^']*'|[^\s#:'"[\]{},-][^#:]*?)(?=:(\s|$))/, variable: /^[&*!][\w./-]+/, atoms: 'true false null yes no on off', keywords: '' },
  toml: { line: /^#/, key: /^\s*(\[{1,2}[^\]]*\]{1,2}|[\w."'-]+(?=\s*=))/, long: ['"""', "'''"], keywords: '', atoms: 'true false inf nan' },
  ini: { line: /^[#;]/, key: /^\s*(\[[^\]]*\]|[^\s=:#;[][^=:]*?(?=\s*[=:]))/, keywords: '', atoms: 'true false yes no on off', quotes: '"' },
  docker: { line: /^#/, variable: /^\$(\{[^}]*\}|\w+)/, ignoreCase: true, atoms: '', keywords: 'add arg as cmd copy entrypoint env expose from healthcheck label maintainer onbuild run shell stopsignal user volume workdir' }
}

const LANGUAGES: Record<string, () => LanguageSupport> = {
  ts: () => javascript({ typescript: true }),
  tsx: () => javascript({ typescript: true, jsx: true }),
  js: () => javascript({ jsx: true }),
  json,
  css,
  html,
  md: () => markdown(),
  py: python,
  rs: rust,
  ...Object.fromEntries(Object.entries(RULES).map(([name, rules]) =>
    [name, () => new LanguageSupport(StreamLanguage.define({ name, languageData: rules.line ? { commentTokens: { line: COMMENT[name] ?? '#' } } : {}, ...simple(rules) }))]))
}
// Read only once a language is asked for, so this may stand below.
const COMMENT: Record<string, string> = Object.fromEntries([
  ...['go', 'java', 'kt', 'cs', 'c', 'swift', 'dart', 'php'].map((name) => [name, '//']),
  ['lua', '--'], ['sql', '--'], ['bat', 'rem'], ['ini', ';']
])
const ALIASES: Record<string, string> = {
  mts: 'ts', cts: 'ts', typescript: 'ts', jsx: 'js', mjs: 'js', cjs: 'js', javascript: 'js', scss: 'css', less: 'css', htm: 'html', svg: 'html',
  xml: 'html', vue: 'html', svelte: 'html', xaml: 'html', csproj: 'html', props: 'html', plist: 'html', markdown: 'md', mdx: 'md', jsonc: 'json', json5: 'json',
  webmanifest: 'json', lock: 'toml', pyi: 'py', python: 'py', rust: 'rs', golang: 'go', kotlin: 'kt', kts: 'kt', gradle: 'java', groovy: 'java', scala: 'java',
  csharp: 'cs', 'c#': 'cs', h: 'c', cc: 'c', cpp: 'c', cxx: 'c', hpp: 'c', hh: 'c', 'c++': 'c', m: 'c', mm: 'c', ruby: 'rb', gemfile: 'rb', rakefile: 'rb',
  bash: 'sh', zsh: 'sh', shell: 'sh', console: 'sh', fish: 'sh', bashrc: 'sh', zshrc: 'sh', profile: 'sh', env: 'sh', powershell: 'ps1', pwsh: 'ps1', psm1: 'ps1',
  psd1: 'ps1', cmd: 'bat', batch: 'bat', yml: 'yaml', cfg: 'ini', conf: 'ini', properties: 'ini', editorconfig: 'ini', gitconfig: 'ini', gitignore: 'sh',
  dockerfile: 'docker', makefile: 'sh', mk: 'sh'
}
const made = new Map<string, LanguageSupport>()

/** By file extension, or by the name after the fence of a code block. */
export function languageNamed(name: string): LanguageSupport | null {
  const wanted = name.toLowerCase()
  const id = Object.hasOwn(ALIASES, wanted) ? ALIASES[wanted] : wanted
  if (!Object.hasOwn(LANGUAGES, id)) return null
  const found = made.get(id) ?? LANGUAGES[id]()
  made.set(id, found)
  return found
}

export const languageOf = (path: string): LanguageSupport | null =>
  languageNamed((path.split(/[\\/]/).pop() ?? '').split('.').pop() ?? '')

const MAX_COLORED = 60_000
export type Token = { text: string; className: string }

/** The text in pieces with the class of each, or null when its language is not known. */
export function colorCode(code: string, name: string): Token[] | null {
  const language = code.length > MAX_COLORED ? null : languageNamed(name)
  if (!language) return null
  const tokens: Token[] = []
  highlightCode(code, language.language.parser.parse(code), classHighlighter,
    (text, className) => tokens.push({ text, className }), () => tokens.push({ text: '\n', className: '' }))
  return tokens
}
