# This is a polymorphic code that prints the string "@f00.b4r"
# It uses XOR obfuscation and some junk code to change its appearance.

def _():
    # Junk code
    a = 1
    b = 2
    c = a + b
    del a, b, c

    # Key parts
    k1 = 0x50
    k2 = 0x05
    key = k1 ^ k2

    # Obfuscated data as a list of integers
    data = [0x15, 0x33, 0x65, 0x65, 0x7B, 0x37, 0x61, 0x27]

    # Junk code again
    d = [x for x in range(10)]
    e = sum(d)
    del d, e

    # Decrypt
    result = ''.join(chr(i ^ key) for i in data)

    # More junk
    f = len(result)
    g = f * 2
    del f, g

    return result

print(_())
