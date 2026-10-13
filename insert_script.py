with open('public/index.html', 'r') as f:
    content = f.read()

insert_after = '</style><script defer="defer" src="/js/init.js"></script>'
insert_this = '<script defer="defer" src="/js/title-scroller.js"></script>'

if insert_after in content:
    new_content = content.replace(insert_after, insert_after + '\n    ' + insert_this, 1)
    with open('public/index.html', 'w') as f:
        f.write(new_content)
    print('Insertion successful')
else:
    print('Insertion failed: string not found')
    # Let's try to find the head close and insert before it
    head_close = '</head>'
    if head_close in content:
        # Insert before the head close
        new_content = content.replace(head_close, '\n    ' + insert_this + '\n' + head_close, 1)
        with open('public/index.html', 'w') as f:
            f.write(new_content)
        print('Inserted before head close as fallback')
    else:
        print('Head close not found either')
