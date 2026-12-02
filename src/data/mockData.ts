export type NavSection = 'home' | 'activity' | 'chat' | 'profile';
export type GroupSection = 'overview' | 'rides' | 'settlements' | 'chat';

export interface NavItem {
  id: NavSection;
  label: string;
  heading: string;
  description: string;
  previewNote: string;
}

export interface GroupSummary {
  id: string;
  name: string;
  memberCount: number;
  direction: 'give' | 'receive';
  amountInr: number;
  lastRideLabel: string;
  description?: string;
}

export interface ActivityItem {
  id: string;
  groupId: string;
  type: 'Ride added' | 'Payment confirmed' | 'Settlement recorded';
  detail: string;
  groupName: string;
  timestamp: string;
  amountInr: number;
  amountPaise?: number;
  direction: 'give' | 'receive';
}

export interface GroupMember {
  id: string;
  userId?: string;
  groupId: string;
  name: string;
  role?: 'ADMIN' | 'MEMBER' | string;
  isCurrentUser?: boolean;
  direction: 'give' | 'receive' | 'settled';
  amountInr: number;
}

export type SplitType = 'equal' | 'custom';

export interface RideShare {
  memberId: string;
  memberName: string;
  amountPaise: number;
}

export interface GroupRide {
  id: string;
  groupId: string;
  description: string;
  dateTime: string;
  amountInr: number;
  amountPaise?: number;
  paidBy: string;
  participantCount: number;
  splitType?: SplitType;
  shares?: RideShare[];
}

export type SettlementStatus = 'Pending' | 'Confirmed' | 'Rejected';

export interface GroupSettlement {
  id: string;
  groupId: string;
  payer: string;
  recipient: string;
  amountInr: number;
  status: SettlementStatus;
  dateLabel: string;
  paymentMethod?: 'CASH' | 'MANUAL_UPI';
  recipientUpiIdSnapshot?: string;
}

export interface GroupMessage {
  id: string;
  groupId: string;
  senderName: string;
  isCurrentUser: boolean;
  text: string;
  timestamp: string;
}

export const NAV_ITEMS: NavItem[] = [
  {
    id: 'home',
    label: 'Home',
    heading: 'Home',
    description: 'Your shared rickshaw balances, active groups, and recent updates.',
    previewNote: '',
  },
  {
    id: 'activity',
    label: 'Activity',
    heading: 'Activity',
    description:
      'A chronological ledger of every shared rickshaw fare, payment confirmation, and settlement across your groups.',
    previewNote: 'Full ride filters and itemized split breakdowns will appear here.',
  },
  {
    id: 'chat',
    label: 'Chat',
    heading: 'Chat',
    description:
      'Lightweight group threads tied to your rides so you can coordinate pickups and confirm UPI payments in one place.',
    previewNote: 'Group ride threads and payment nudges will appear here.',
  },
  {
    id: 'profile',
    label: 'Profile',
    heading: 'Profile',
    description:
      'Manage your display name, default UPI handle, commute preferences, and notification settings.',
    previewNote: 'Account preferences and UPI details will appear here.',
  },
];

export const MOCK_USER = {
  name: 'Shubham',
  greeting: 'Good evening',
};

export const MOCK_BALANCE = {
  youOwe: 140,
  youGet: 560,
};

export const MOCK_GROUPS: GroupSummary[] = [
  {
    id: 'college-friends',
    name: 'College Friends',
    memberCount: 5,
    direction: 'receive',
    amountInr: 560,
    lastRideLabel: 'Station to Campus Gate',
    description: 'Daily station-to-campus auto pool',
  },
  {
    id: 'daily-commute',
    name: 'Daily Commute',
    memberCount: 3,
    direction: 'give',
    amountInr: 140,
    lastRideLabel: 'Metro Exit 2 to Tech Park',
    description: 'Weekday morning metro feeder rides',
  },
];

export const MOCK_ACTIVITIES: ActivityItem[] = [
  {
    id: 'act-1',
    groupId: 'college-friends',
    type: 'Ride added',
    detail: 'Station to Campus Gate',
    groupName: 'College Friends',
    timestamp: 'Today, 6:40 PM',
    amountInr: 120,
    direction: 'receive',
  },
  {
    id: 'act-2',
    groupId: 'daily-commute',
    type: 'Payment confirmed',
    detail: 'Rohan confirmed your share',
    groupName: 'Daily Commute',
    timestamp: 'Yesterday, 9:15 AM',
    amountInr: 140,
    direction: 'give',
  },
  {
    id: 'act-3',
    groupId: 'college-friends',
    type: 'Settlement recorded',
    detail: 'Meera settled weekly auto split',
    groupName: 'College Friends',
    timestamp: '24 Nov',
    amountInr: 440,
    direction: 'receive',
  },
];

export const MOCK_GROUP_MEMBERS: GroupMember[] = [
  {
    id: 'mem-cf-1',
    groupId: 'college-friends',
    name: 'Shubham',
    isCurrentUser: true,
    direction: 'receive',
    amountInr: 560,
  },
  {
    id: 'mem-cf-2',
    groupId: 'college-friends',
    name: 'Meera',
    direction: 'give',
    amountInr: 220,
  },
  {
    id: 'mem-cf-3',
    groupId: 'college-friends',
    name: 'Aarav',
    direction: 'give',
    amountInr: 180,
  },
  {
    id: 'mem-cf-4',
    groupId: 'college-friends',
    name: 'Kabir',
    direction: 'give',
    amountInr: 160,
  },
  {
    id: 'mem-cf-5',
    groupId: 'college-friends',
    name: 'Priya',
    direction: 'settled',
    amountInr: 0,
  },
  {
    id: 'mem-dc-1',
    groupId: 'daily-commute',
    name: 'Shubham',
    isCurrentUser: true,
    direction: 'give',
    amountInr: 140,
  },
  {
    id: 'mem-dc-2',
    groupId: 'daily-commute',
    name: 'Rohan',
    direction: 'receive',
    amountInr: 140,
  },
  {
    id: 'mem-dc-3',
    groupId: 'daily-commute',
    name: 'Ananya',
    direction: 'settled',
    amountInr: 0,
  },
];

export const MOCK_GROUP_RIDES: GroupRide[] = [
  {
    id: 'ride-cf-1',
    groupId: 'college-friends',
    description: 'Station to Campus Gate',
    dateTime: 'Today, 6:40 PM',
    amountInr: 120,
    paidBy: 'Shubham',
    participantCount: 4,
  },
  {
    id: 'ride-cf-2',
    groupId: 'college-friends',
    description: 'Campus Gate to Hostel Block B',
    dateTime: 'Yesterday, 7:15 PM',
    amountInr: 90,
    paidBy: 'Shubham',
    participantCount: 3,
  },
  {
    id: 'ride-cf-3',
    groupId: 'college-friends',
    description: 'Main Market to Railway Station',
    dateTime: '23 Nov, 5:30 PM',
    amountInr: 150,
    paidBy: 'Meera',
    participantCount: 5,
  },
  {
    id: 'ride-dc-1',
    groupId: 'daily-commute',
    description: 'Metro Exit 2 to Tech Park',
    dateTime: 'Yesterday, 9:15 AM',
    amountInr: 90,
    paidBy: 'Rohan',
    participantCount: 3,
  },
  {
    id: 'ride-dc-2',
    groupId: 'daily-commute',
    description: 'Tech Park Gate 1 to Metro Exit 2',
    dateTime: '24 Nov, 6:50 PM',
    amountInr: 105,
    paidBy: 'Rohan',
    participantCount: 3,
  },
];

export const MOCK_GROUP_SETTLEMENTS: GroupSettlement[] = [
  {
    id: 'set-cf-1',
    groupId: 'college-friends',
    payer: 'Meera',
    recipient: 'Shubham',
    amountInr: 440,
    status: 'Confirmed',
    dateLabel: '24 Nov',
  },
  {
    id: 'set-cf-2',
    groupId: 'college-friends',
    payer: 'Aarav',
    recipient: 'Shubham',
    amountInr: 180,
    status: 'Pending',
    dateLabel: 'Today',
  },
  {
    id: 'set-cf-3',
    groupId: 'college-friends',
    payer: 'Kabir',
    recipient: 'Shubham',
    amountInr: 120,
    status: 'Rejected',
    dateLabel: '22 Nov',
  },
  {
    id: 'set-dc-1',
    groupId: 'daily-commute',
    payer: 'Shubham',
    recipient: 'Rohan',
    amountInr: 140,
    status: 'Confirmed',
    dateLabel: 'Yesterday',
  },
  {
    id: 'set-dc-2',
    groupId: 'daily-commute',
    payer: 'Ananya',
    recipient: 'Rohan',
    amountInr: 70,
    status: 'Pending',
    dateLabel: '24 Nov',
  },
];

export const MOCK_GROUP_MESSAGES: GroupMessage[] = [
  {
    id: 'msg-cf-1',
    groupId: 'college-friends',
    senderName: 'Meera',
    isCurrentUser: false,
    text: 'Are we taking the 6:30 auto from the East exit?',
    timestamp: '6:22 PM',
  },
  {
    id: 'msg-cf-2',
    groupId: 'college-friends',
    senderName: 'Shubham',
    isCurrentUser: true,
    text: 'Yes, already outside Gate 2. Paid ₹120 for all four of us.',
    timestamp: '6:41 PM',
  },
  {
    id: 'msg-cf-3',
    groupId: 'college-friends',
    senderName: 'Aarav',
    isCurrentUser: false,
    text: 'Sent my split on UPI, please check!',
    timestamp: '6:48 PM',
  },
  {
    id: 'msg-dc-1',
    groupId: 'daily-commute',
    senderName: 'Rohan',
    isCurrentUser: false,
    text: 'Reached Metro Exit 2, rickshaw is waiting near the tea stall.',
    timestamp: '9:05 AM',
  },
  {
    id: 'msg-dc-2',
    groupId: 'daily-commute',
    senderName: 'Shubham',
    isCurrentUser: true,
    text: 'On my way down the stairs, 2 mins.',
    timestamp: '9:07 AM',
  },
];

export function formatInr(amount: number): string {
  return `₹${amount.toLocaleString('en-IN')}`;
}

export function getTimeBasedGreeting(date: Date = new Date()): string {
  const hour = date.getHours();
  if (hour < 12) {
    return 'Good morning';
  }
  if (hour < 17) {
    return 'Good afternoon';
  }
  return 'Good evening';
}
