import {
  Balloon,
  Bike,
  Bird,
  Bone,
  Bot,
  BrickWall,
  Building2,
  Cat,
  Cloud,
  CloudLightning,
  Coffee,
  Disc3,
  Dog,
  Drum,
  Fish,
  Flame,
  Guitar,
  Frame,
  Landmark,
  Mountain,
  Sailboat,
  Headphones,
  Laptop,
  Medal,
  Orbit,
  PawPrint,
  Pizza,
  Rocket,
  Shell,
  Soup,
  Sparkles,
  Swords,
  Waves,
  Wind,
  Zap,
  type LucideIcon,
} from "lucide-react";

/**
 * A small icon for each prompt card, subject, and twist in
 * config/prompts.ts. A new id without an entry here gets the default.
 */
const CARD: Record<string, LucideIcon> = {
  "mona-lisa": Frame,
  "great-wave": Waves,
  "taj-mahal": Landmark,
  "golden-gate": Landmark,
  "sydney-opera": Sailboat,
  "machu-picchu": Mountain,
  "pelican-bicycle": Bike,
  "cat-kubernetes": Cat,
  "trex-ramen": Soup,
  "frog-skateboard": Swords,
  "octopus-drums": Drum,
  "robot-cactus": Bot,
  "penguin-wave": Waves,
  "giraffe-balloon": Balloon,
  "snail-rocket": Rocket,
  "dragon-marshmallows": Flame,
  "raccoon-pizza": Pizza,
  "astronaut-dog": Dog,
  "lighthouse-storm": CloudLightning,
  "bear-canoe": Fish,
  "fox-headphones": Headphones,
  "sloth-marathon": Medal,
  "whale-city": Building2,
  "llama-laptop": Laptop,
};

const SUBJECT: Record<string, LucideIcon> = {
  pelican: Bird,
  "cyber-raccoon": PawPrint,
  "samurai-frog": Swords,
  "cloud-architect": Cloud,
  "t-rex": Bone,
  astronaut: Rocket,
  octopus: Shell,
  robot: Bot,
};

const TWIST: Record<string, LucideIcon> = {
  bicycle: Bike,
  firewall: BrickWall,
  rave: Disc3,
  espresso: Coffee,
  toaster: Zap,
  planets: Orbit,
  kite: Wind,
  guitar: Guitar,
};

export const cardIcon = (id: string): LucideIcon => CARD[id] ?? Sparkles;
export const subjectIcon = (id: string): LucideIcon => SUBJECT[id] ?? Sparkles;
export const twistIcon = (id: string): LucideIcon => TWIST[id] ?? Sparkles;
