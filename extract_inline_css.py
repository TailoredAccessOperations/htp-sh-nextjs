import re

with open('public/index.html', 'r') as f:
    html = f.read()

# Pattern to find the style tag with id="htp-inline-theme"
pattern = r'<style id="htp-inline-theme">(.*?)</style>'
match = re.search(pattern, html, re.DOTALL)

if match:
    css_content = match.group(1)
    # Write the CSS to a file
    with open('public/htp-inline-theme.css', 'w') as css_file:
        css_file.write(css_content)
    print(f'Extracted CSS, length: {len(css_content)} characters')
    
    # Replace the style tag with a link tag
    # We replace the entire match (including the tags) with the link tag
    new_html = html.replace(match.group(0), '<link rel="stylesheet" href="/htp-inline-theme.css">')
    
    # Write the modified HTML back
    with open('public/index.html', 'w') as f:
        f.write(new_html)
    print('Replaced inline style with link tag in index.html')
else:
    print('Could not find the inline style block')
