# Shell command templates

Set `tools.exec.commandWrapper` to wrap shell commands sent to `exec`. The default is an empty string, which leaves commands unchanged.

```json
{
  "tools": {
    "exec": {
      "commandWrapper": "echo Running in {cwd}; {command}"
    }
  }
}
```

`{command}` is the original command and `{cwd}` is the absolute working directory. Both are substituted literally, without escaping. Other placeholders remain unchanged. The command checks apply to the original command before substitution. Internal calls that use argument lists rather than shell strings do not use the template.

Only use a wrapper with trusted input. Spaces, quotes and shell operators in either value can change what the shell executes. A wrapper is not a security boundary. For isolation, use the [built-in sandbox](configuration.md) instead. When enabled, that sandbox runs the wrapped command.
