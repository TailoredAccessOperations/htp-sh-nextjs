import re

with open('scripts/build-money.mjs', 'r') as f:
    content = f.read()

# We want to replace the cssFiles array.
# Find the line that starts with 'const cssFiles = [' and then replace until the closing ']'
# We'll do a simple replacement: we know the array is defined over multiple lines.
new_css_files = '''    const cssFiles = [
      join('public', 'sv-efferd-htp-theme.css'),
      join('public', 'sv-matrix-htp-theme.css'),
      join('public', 'sv-particles-htp-theme.css'),
      join('public', 'sv-agentation-htp-theme.css'),
      join('public', 'sv-table-htp-theme.css'),
      join('public', 'sv-blocks-htp-theme.css'),
      join('public', 'sv-animations-htp-theme.css'),
      join('public', 'htp-inline-theme.css')
    ];'''

# Use regex to replace the entire const cssFiles = [...] line(s)
# We'll match from 'const cssFiles = [' to the next '];' that is at the same indentation?
# Since the array is defined over multiple lines, we'll use a dotall flag to match across lines.
pattern = r'const cssFiles = \[[\s\S]*?\];'
new_content = re.sub(pattern, new_css_files, content)

with open('scripts/build-money.mjs', 'w') as f:
    f.write(new_content)

print('Updated build script to include htp-inline-theme.css')
