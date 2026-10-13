#!/bin/bash
BASE_URL="https://htp.sh"
ASSETS_FILE="/Users/piv/still-firefly-7b67ebk/real_assets.txt"
OUTPUT_DIR="."

# Create directory structure
mkdir -p imgs music

# Process each asset
while IFS= read -r asset; do
    # Skip empty lines
    [ -z "$asset" ] && continue
    
    # Skip special cases
    [[ $asset == mailto:* ]] && continue
    [[ $asset == *"uname%20-a"* ]] && continue
    [[ $asset == *"swap"* ]] && continue
    [[ $asset == *'${c(n.file)}'* ]] && continue
    [[ $asset == *'/*' ]] && continue
    [ "$asset" = "'/cdn-cgi/challenge-platform/scripts/jsd/main.js'" ] && continue
    
    # Determine the URL to fetch
    if [[ $asset == http* ]]; then
        # Absolute URL
        url="$asset"
    elif [[ $asset == /* ]]; then
        # Root-relative URL
        url="${BASE_URL}${asset}"
    else
        # Relative URL
        url="${BASE_URL}/${asset}"
    fi
    
    # Determine local file path
    if [[ $asset == http* ]]; then
        # For absolute URLs, we want to save them with a meaningful name
        # Extract the path after the domain
        local_path="${asset#https://*}"
        local_path="${local_path#http://*}"
        # Remove leading slash if present
        local_path="${local_path#/}"
        # If empty or just domain, use index.html
        [ -z "$local_path" ] && local_path="index.html"
    else
        local_path="$asset"
    fi
    
    # Skip if it looks like it's not a real file path
    [[ $local_path == *[\ \?*] ]] && continue
    
    # Create directory if needed
    mkdir -p "$(dirname "$local_path")"
    
    # Download the asset
    echo "Downloading: $url -> $local_path"
    curl -sfL "$url" -o "$local_path" || echo "Failed to download: $url"
    
done < "$ASSETS_FILE"

echo "Asset download complete!"
