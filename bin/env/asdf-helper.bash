# asdf helpers for the asdf branch of bin/env/*-setup (mise path does not use this).

function asdf-load() {
  if type "asdf" > /dev/null 2>&1; then
    echo "asdf OK"
  elif type "mise" > /dev/null 2>&1; then
    echo "mise OK (skipping asdf)"
  elif [[ -f ~/.asdf/asdf.sh ]]; then
    echo "sourcing asdf from ~/.asdf/asdf.sh"
    # shellcheck disable=SC1090
    source ~/.asdf/asdf.sh
  else
    echo "WARNING: neither asdf nor mise found; tool versions may not be set correctly" >&2
  fi
}

function asdf-update-plugin() {
  local plugin="${ASDF_PLUGIN:?ASDF_PLUGIN required}"
  local plugin_url="${ASDF_PLUGIN_URL:-}"
  local project_dir="${PROJECT_DIR:?PROJECT_DIR required}"

  asdf-load
  if ! type "asdf" > /dev/null 2>&1; then
    echo "ERROR: asdf not available" >&2
    return 1
  fi

  if asdf plugin list | grep -q "^${plugin}$"; then
    echo "asdf ${plugin} found: updating"
    asdf plugin update "$plugin"
  else
    echo "asdf ${plugin} NOT found: installing"
    if [[ -n "$plugin_url" ]]; then
      asdf plugin add "$plugin" "$plugin_url"
    else
      asdf plugin add "$plugin"
    fi
  fi
  cd "$project_dir"
  asdf install "$plugin"
}

# vi: ft=sh
