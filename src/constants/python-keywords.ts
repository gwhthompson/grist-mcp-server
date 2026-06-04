// Python 3.12 keywords - cannot be used as column IDs or table names
// https://docs.python.org/3/reference/lexical_analysis.html#keywords
export const PYTHON_KEYWORDS = new Set([
  // Boolean and None
  'False',
  'None',
  'True',

  // Logical operators
  'and',
  'not',
  'or',

  // Control flow
  'if',
  'elif',
  'else',
  'for',
  'while',
  'break',
  'continue',
  'pass',

  // Function and class definition
  'def',
  'class',
  'lambda',
  'return',
  'yield',

  // Exception handling
  'try',
  'except',
  'finally',
  'raise',

  // Import and module
  'import',
  'from',
  'as',

  // Scope and context
  'global',
  'nonlocal',
  'with',

  // Async/await (Python 3.5+)
  'async',
  'await',

  // Other
  'assert',
  'del',
  'in',
  'is'
])
