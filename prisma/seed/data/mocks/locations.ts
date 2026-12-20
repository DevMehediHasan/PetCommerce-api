// Copied from the frontend repo (src/mocks/locations.ts) so the seed reproduces the mock shop exactly.
// Keep in sync by hand when the frontend mocks change. Seed data only — never imported by src/.

import type {
  Area,
  District,
  Division,
  ShippingZone,
} from '../../../../src/contract/types/index.js';

import { mockId } from './utils.js';

/** All 8 divisions and 64 districts of Bangladesh. */
const DIVISIONS: Record<string, string[]> = {
  Barishal: ['Barguna', 'Barishal', 'Bhola', 'Jhalokati', 'Patuakhali', 'Pirojpur'],
  Chattogram: [
    'Bandarban',
    'Brahmanbaria',
    'Chandpur',
    'Chattogram',
    "Cox's Bazar",
    'Cumilla',
    'Feni',
    'Khagrachhari',
    'Lakshmipur',
    'Noakhali',
    'Rangamati',
  ],
  Dhaka: [
    'Dhaka',
    'Faridpur',
    'Gazipur',
    'Gopalganj',
    'Kishoreganj',
    'Madaripur',
    'Manikganj',
    'Munshiganj',
    'Narayanganj',
    'Narsingdi',
    'Rajbari',
    'Shariatpur',
    'Tangail',
  ],
  Khulna: [
    'Bagerhat',
    'Chuadanga',
    'Jashore',
    'Jhenaidah',
    'Khulna',
    'Kushtia',
    'Magura',
    'Meherpur',
    'Narail',
    'Satkhira',
  ],
  Mymensingh: ['Jamalpur', 'Mymensingh', 'Netrokona', 'Sherpur'],
  Rajshahi: [
    'Bogura',
    'Chapai Nawabganj',
    'Joypurhat',
    'Naogaon',
    'Natore',
    'Pabna',
    'Rajshahi',
    'Sirajganj',
  ],
  Rangpur: [
    'Dinajpur',
    'Gaibandha',
    'Kurigram',
    'Lalmonirhat',
    'Nilphamari',
    'Panchagarh',
    'Rangpur',
    'Thakurgaon',
  ],
  Sylhet: ['Habiganj', 'Moulvibazar', 'Sunamganj', 'Sylhet'],
};

/**
 * Thanas/areas for major districts. Dhaka city thanas are "inside_dhaka"; everything else is
 * "outside_dhaka". Districts without a list get "<District> Sadar" + "Other area" in the mock;
 * the real backend will provide the full list.
 */
const DHAKA_CITY = [
  'Adabor',
  'Badda',
  'Banani',
  'Bangshal',
  'Cantonment',
  'Demra',
  'Dhanmondi',
  'Gulshan',
  'Hazaribagh',
  'Jatrabari',
  'Kadamtali',
  'Kafrul',
  'Kamrangirchar',
  'Khilgaon',
  'Khilkhet',
  'Kotwali',
  'Lalbagh',
  'Mirpur',
  'Mohammadpur',
  'Motijheel',
  'New Market',
  'Pallabi',
  'Ramna',
  'Rampura',
  'Sabujbagh',
  'Shah Ali',
  'Shahbagh',
  'Sher-e-Bangla Nagar',
  'Shyampur',
  'Sutrapur',
  'Tejgaon',
  'Turag',
  'Uttara',
  'Uttarkhan',
  'Vatara',
  'Wari',
];

const AREAS: Record<string, Array<[name: string, zone: ShippingZone]>> = {
  Dhaka: [
    ...DHAKA_CITY.map((name): [string, ShippingZone] => [name, 'inside_dhaka']),
    ['Savar', 'outside_dhaka'],
    ['Keraniganj', 'outside_dhaka'],
    ['Dhamrai', 'outside_dhaka'],
    ['Dohar', 'outside_dhaka'],
    ['Nawabganj', 'outside_dhaka'],
  ],
  Chattogram: [
    'Panchlaish',
    'Kotwali',
    'Double Mooring',
    'Pahartali',
    'Halishahar',
    'Bayazid',
    'Chandgaon',
    'Bakalia',
    'Khulshi',
    'Patenga',
    'Hathazari',
    'Sitakunda',
    'Patiya',
  ].map((name) => [name, 'outside_dhaka']),
  Gazipur: ['Gazipur Sadar', 'Tongi', 'Kaliakair', 'Kapasia', 'Sreepur', 'Kaliganj'].map((name) => [
    name,
    'outside_dhaka',
  ]),
  Narayanganj: [
    'Narayanganj Sadar',
    'Siddhirganj',
    'Fatullah',
    'Rupganj',
    'Sonargaon',
    'Araihazar',
  ].map((name) => [name, 'outside_dhaka']),
  Sylhet: ['Sylhet Sadar', 'South Surma', 'Beanibazar', 'Golapganj', 'Companiganj'].map((name) => [
    name,
    'outside_dhaka',
  ]),
};

export const divisions: Division[] = Object.keys(DIVISIONS)
  .sort()
  .map((name) => ({ id: mockId(`division:${name}`), name }));

export const districts: District[] = Object.entries(DIVISIONS).flatMap(([division, names]) =>
  [...names].sort().map((name) => ({
    id: mockId(`district:${name}`),
    divisionId: mockId(`division:${division}`),
    name,
    shippingZone: districtZone(name),
  })),
);

/** One zone for the district if all its areas share it; null if it depends on the area. */
function districtZone(name: string): ShippingZone | null {
  const zones = new Set((AREAS[name] ?? []).map(([, zone]) => zone));
  if (zones.size === 0) return 'outside_dhaka';
  return zones.size === 1 ? [...zones][0]! : null;
}

export const areas: Area[] = districts.flatMap((district) => {
  const list = AREAS[district.name] ?? [
    [`${district.name} Sadar`, 'outside_dhaka'],
    ['Other area', 'outside_dhaka'],
  ];
  return list.map(([name, shippingZone]) => ({
    id: mockId(`area:${district.name}:${name}`),
    districtId: district.id,
    name,
    shippingZone,
  }));
});
