# demo

Flag-like tokens inside comments and quoted string values must not trigger phantom flags:

```bash
# demo --comment-ghost
demo --output "out --quoted-ghost.txt" --verbose # --trailing-ghost
demo --no-color --config '--single-quoted-ghost.json' --port 8080
demo --output "--dash-prefixed-value" --verbose
```

