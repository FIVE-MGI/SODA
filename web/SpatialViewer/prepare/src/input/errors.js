// A file the run cannot use, said for people: what is wrong with which file, and the one thing to do.
// The page shows its message as it is (src/pipeline/errors.js: a named error class is a refusal, not a bug).

export class FileProblem extends Error {
  constructor(message) { super(message); this.name = 'FileProblem'; }
}
