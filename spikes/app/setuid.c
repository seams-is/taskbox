/* Stands in for Softnet: a root-owned setuid binary. Prints real and effective uid, then exits. */
#include <stdio.h>
#include <unistd.h>
int main(void) { printf("softnet-standin uid=%d euid=%d\n", getuid(), geteuid()); return geteuid() == 0 ? 0 : 1; }
