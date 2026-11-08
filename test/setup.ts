// Git exports GIT_DIR, GIT_INDEX_FILE and similar to hooks. Tests that run git in temporary
// repos would inherit them and write into the repo that is being committed. The tests pass the
// GIT_AUTHOR_* and GIT_COMMITTER_* values they need through their own `env` option.
for (const key of Object.keys(process.env)) {
  if (key.startsWith("GIT_")) delete process.env[key];
}
