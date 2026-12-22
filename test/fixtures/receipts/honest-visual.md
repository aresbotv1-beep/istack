## Summary

Save button restyled.

## Evidence

| Before                                                          | After                                                         |
| --------------------------------------------------------------- | ------------------------------------------------------------- |
| ![C1 before](https://github.com/user-attachments/assets/before) | ![C1 after](https://github.com/user-attachments/assets/after) |

```receipts
{
  "version": 1,
  "head": "3f2a9c1e5b7d4f6a8c0e2b4d6f8a0c2e4b6d8f0a",
  "door": {
    "kind": "two-way",
    "blastRadius": "the Save button on the settings page only"
  },
  "claims": [
    {
      "id": "C1",
      "kind": "visual",
      "statement": "Save button uses the primary colour",
      "surface": "http://localhost:5173/settings",
      "before": {
        "sha256": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        "url": "https://github.com/user-attachments/assets/before"
      },
      "after": {
        "sha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "url": "https://github.com/user-attachments/assets/after"
      }
    },
    {
      "id": "C2",
      "kind": "red-green",
      "statement": "Save is disabled until the form is dirty",
      "command": "npx vitest run test/settings.test.tsx",
      "red": {
        "sha": "9e8d7c6",
        "exitCode": 1
      },
      "green": {
        "sha": "3f2a9c1",
        "exitCode": 0
      }
    }
  ]
}
```
