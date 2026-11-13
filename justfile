default:
  just --list

release *args:
  releaser release --config release_config.yaml {{args}}
