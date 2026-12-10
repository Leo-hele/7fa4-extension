/** 与宿主无关的常量（这些文件要能在纯 Node 下被引用，不 import vscode）。 */

export const HOSTS: Record<string, string> = { jx: 'jx.7fa4.cn', in: 'in.7fa4.cn' };
export const DEFAULT_PORT = 8888;
export const PASSWORD_SALT = 'syzoj2_xxx';

export const DEFAULT_TEMPLATE = `// {{no}} {{title}}
// 时间限制 {{time}} · 内存限制 {{memory}}
// {{url}}
#include <bits/stdc++.h>
using namespace std;

int main() {
    ios::sync_with_stdio(false);
    cin.tie(nullptr);
{{freopen}}    return 0;
}
`;
