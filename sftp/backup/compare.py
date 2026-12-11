import sys
import os
import shutil
import subprocess
import tempfile


def open_diff_near(file1, file2, diff_line, context=20):
    """把两个文件在 diff_line 上下 context 行截取出来，用 VS Code diff 打开"""
    tmpdir = tempfile.mkdtemp(prefix='cmp_')
    tmp1 = os.path.join(tmpdir, os.path.basename(file1))
    tmp2 = os.path.join(tmpdir, os.path.basename(file2))

    def truncate(src, dst):
        with open(src, 'r', encoding='utf-8', errors='replace') as fi, \
             open(dst, 'w', encoding='utf-8') as fo:
            start = max(1, diff_line - context)
            end = diff_line + context
            for i, line in enumerate(fi, 1):
                if i < start:
                    continue
                if i > end:
                    break
                fo.write(line)

    truncate(file1, tmp1)
    truncate(file2, tmp2)

    code_cmd = shutil.which('code') or shutil.which('code.cmd')
    if code_cmd:
        subprocess.run([code_cmd, '--diff', tmp1, tmp2])
    else:
        subprocess.run(f'code --diff "{tmp1}" "{tmp2}"', shell=True)


def compare_first_diff(file1, file2):
    with open(file1, 'r', encoding='utf-8', errors='replace') as f1, \
         open(file2, 'r', encoding='utf-8', errors='replace') as f2:
        line_no = 1
        while True:
            line1 = f1.readline()
            line2 = f2.readline()
            if line1 == '' and line2 == '':
                print("两个文件完全相同")
                return
            if line1 != line2:
                print(f"第一个不同在第 {line_no} 行：")
                print(f"  {os.path.basename(file1)}: {line1.rstrip() if line1 else '<EOF>'}")
                print(f"  {os.path.basename(file2)}: {line2.rstrip() if line2 else '<EOF>'}")
                open_diff_near(file1, file2, line_no)
                return
            line_no += 1


if __name__ == "__main__":
    if len(sys.argv) < 3:
        print("用法: python compare.py 文件1 文件2")
    else:
        compare_first_diff(sys.argv[1], sys.argv[2])