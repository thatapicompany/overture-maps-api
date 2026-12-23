import { parseAddressRow } from '../../../bigquery/row-parsers/bq-address-row.parser';
import { toAddressDto } from './address-response.dto';

const row = (ext_distance: any) => ({
  id: 'address-1',
  geometry: { value: 'POINT(-0.1276 51.5072)' },
  version: 1,
  country: 'GB',
  street: 'Example Street',
  number: '1',
  ext_distance,
});
const properties = (ext_distance: any, query: any = {}) =>
  toAddressDto(parseAddressRow(row(ext_distance)), query).properties as any;

describe('toAddressDto', () => {
  it('returns the distance in metres, to the centimetre', () => {
    expect(properties(25.608123).ext_distance).toBe(25.61);
  });

  it('keeps a distance of zero', () => {
    expect(properties(0).ext_distance).toBe(0);
  });

  it('leaves the distance out when the query had none', () => {
    expect(properties(undefined).ext_distance).toBeUndefined();
  });

  it('follows includes: absent unless named', () => {
    expect(properties(25.6, { includes: ['number', 'street'] })).toEqual({ number: '1', street: 'Example Street' });
    expect(properties(25.6, { includes: ['number', 'ext_distance'] })).toEqual({ number: '1', ext_distance: 25.6 });
  });
});
