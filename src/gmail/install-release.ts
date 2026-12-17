/** Pins from https://github.com/openclaw/gogcli/releases/download/v0.49.0/checksums.txt
 * (also GitHub release 475632631 asset digests). Never fetch trust data at install time. */
const version = '0.49.0';
const pins: Readonly<Record<string, string>> = {
  darwin_amd64: 'eace745d430319a3f44eb28202639c2653e36f7c44ff52c5cadc34abb757a090',
  darwin_arm64: 'e68ff7fe4a6dcc5082c9b869ec3a6481fd7ae9177b146916a72d375c9e556fe2',
  linux_amd64: 'f9e382a102ea6e0a4d5138b1f756768f9bc8b08e7d9fd84e22915cbd70ab5244',
  linux_arm64: '200c935e4d9fdc52106d7e29cdd0a845cfe27a15815cb6a47d9470a204487105',
  windows_amd64: 'dfe8230952079bfae38af8b5baaa2a18957c2dca0c0ae1af102e12c4c1811665',
  windows_arm64: 'a9a4848260f48df82e1622fff737007ea5d401a807730be492ac1a53def9b242',
};

export function gogRelease(platform: NodeJS.Platform, arch: string): { url: string; sha256: string; zip: boolean } {
  const zip = platform === 'win32';
  const target = `${zip ? 'windows' : platform}_${arch === 'x64' ? 'amd64' : arch}`;
  const sha256 = pins[target];
  if (!sha256) throw new Error(`Unsupported gog platform: ${platform}/${arch}`);
  const asset = `gogcli_${version}_${target}.${zip ? 'zip' : 'tar.gz'}`;
  return { url: `https://github.com/openclaw/gogcli/releases/download/v${version}/${asset}`, sha256, zip };
}
