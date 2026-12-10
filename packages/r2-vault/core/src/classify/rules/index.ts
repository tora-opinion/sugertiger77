export interface ClassifierRule {
  id: string;
  name: string;
  platform: 'any' | 'win32' | 'darwin';
  patterns: readonly string[];
  verdict: 'keep' | 'skip';
  detail: string;
}

/** Original, compact path rules based on common application conventions. */
export const CLASSIFIER_RULES: readonly ClassifierRule[] = [
  {
    id: 'common-save-locations', name: '一般的なゲームデータ', platform: 'any', verdict: 'keep',
    patterns: [
      '**/Documents/My Games/**', '**/Saved Games/**',
      '**/AppData/LocalLow/*/*/*.sav', '**/AppData/LocalLow/*/*/SaveGames/**',
      '**/steam/userdata/*/*/remote/**', '**/steamapps/userdata/*/*/remote/**',
      '**/Epic/LocalData/**', '**/GOG.com/Galaxy/storage/**',
      '**/Library/Application Support/*/**', '**/Library/Preferences/*.plist',
    ],
    detail: 'ゲームのセーブまたは設定データとして知られる場所',
  },
  {
    id: 'launcher-configs', name: 'ゲームランチャーの設定', platform: 'any', verdict: 'keep',
    patterns: [
      '**/Steam/config/**', '**/AppData/Roaming/Steam/config/**', '**/AppData/Local/EpicGamesLauncher/Saved/Config/**',
      '**/AppData/Local/GOG.com/Galaxy/config/**', '**/AppData/Roaming/Battle.net/**',
      '**/AppData/Roaming/EA Desktop/**', '**/AppData/Local/Ubisoft Game Launcher/**',
    ],
    detail: 'ゲームランチャーのユーザー設定データ',
  },
  {
    id: 'install-bodies', name: 'アプリのインストール先', platform: 'any', verdict: 'skip',
    patterns: [
      '**/steamapps/common/**', '**/Epic Games/**', '**/GOG Galaxy/Games/**',
      '**/Riot Games/**', '**/Battle.net/**', '**/Program Files/**',
      '**/Program Files (x86)/**', '/Applications/**',
    ],
    detail: 'アプリのインストール先のため再取得可能',
  },
  { id: 'minecraft', name: 'Minecraft', platform: 'any', verdict: 'keep', patterns: ['**/.minecraft/saves/**', '**/.minecraft/options.txt'], detail: 'Minecraftのワールドまたは設定データ' },
  { id: 'stardew-valley', name: 'Stardew Valley', platform: 'any', verdict: 'keep', patterns: ['**/AppData/Roaming/StardewValley/Saves/**', '**/.config/StardewValley/Saves/**'], detail: 'Stardew Valleyのセーブデータ' },
  { id: 'witcher-3', name: 'The Witcher 3', platform: 'any', verdict: 'keep', patterns: ['**/Documents/The Witcher 3/**', '**/Documents/witcher3/**'], detail: 'The Witcher 3のセーブまたは設定データ' },
  { id: 'skyrim', name: 'The Elder Scrolls V: Skyrim', platform: 'any', verdict: 'keep', patterns: ['**/Documents/My Games/Skyrim/**', '**/Documents/My Games/Skyrim Special Edition/**'], detail: 'Skyrimのセーブまたは設定データ' },
  { id: 'fallout-4', name: 'Fallout 4', platform: 'any', verdict: 'keep', patterns: ['**/Documents/My Games/Fallout4/**'], detail: 'Fallout 4のセーブまたは設定データ' },
  { id: 'cyberpunk-2077', name: 'Cyberpunk 2077', platform: 'any', verdict: 'keep', patterns: ['**/AppData/Local/CD Projekt Red/Cyberpunk 2077/**'], detail: 'Cyberpunk 2077のセーブまたは設定データ' },
  { id: 'baldurs-gate-3', name: "Baldur's Gate 3", platform: 'any', verdict: 'keep', patterns: ["**/AppData/Local/Larian Studios/Baldur's Gate 3/**"], detail: 'Baldur’s Gate 3のセーブまたは設定データ' },
  { id: 'civilization-6', name: 'Sid Meier’s Civilization VI', platform: 'any', verdict: 'keep', patterns: ['**/Documents/My Games/Sid Meier’s Civilization VI/**', "**/Documents/My Games/Sid Meier's Civilization VI/**", '**/Documents/My Games/Sid Meiers Civilization VI/**'], detail: 'Civilization VIのセーブまたは設定データ' },
  { id: 'hades', name: 'Hades', platform: 'any', verdict: 'keep', patterns: ['**/Saved Games/Hades/**', '**/AppData/Local/Supergiant Games/Hades/**'], detail: 'Hadesのセーブまたは設定データ' },
  { id: 'terraria', name: 'Terraria', platform: 'any', verdict: 'keep', patterns: ['**/Documents/My Games/Terraria/**', '**/AppData/Roaming/Terraria/Players/**', '**/AppData/Roaming/Terraria/Worlds/**'], detail: 'Terrariaのプレイヤーまたはワールドデータ' },
  { id: 'elden-ring', name: 'ELDEN RING', platform: 'any', verdict: 'keep', patterns: ['**/AppData/Roaming/EldenRing/**'], detail: 'ELDEN RINGのセーブデータ' },
  { id: 'sims-4', name: 'The Sims 4', platform: 'any', verdict: 'keep', patterns: ['**/Documents/Electronic Arts/The Sims 4/**'], detail: 'The Sims 4のセーブまたは設定データ' },
  { id: 'no-mans-sky', name: "No Man's Sky", platform: 'any', verdict: 'keep', patterns: ['**/AppData/Roaming/HelloGames/NMS/**'], detail: 'No Man’s Skyのセーブデータ' },
  { id: 'valheim', name: 'Valheim', platform: 'any', verdict: 'keep', patterns: ['**/LocalLow/IronGate/Valheim/**'], detail: 'Valheimのセーブまたは設定データ' },
  { id: 'factorio', name: 'Factorio', platform: 'any', verdict: 'keep', patterns: ['**/AppData/Roaming/Factorio/**', '**/Library/Application Support/factorio/**'], detail: 'Factorioのセーブまたは設定データ' },
];
