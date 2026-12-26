package demo;

final class CacheAside {
    static Flight load(String id) {
        Flight hit = CacheDao.get(id);
        if (hit != null) {
            return hit;
        }
        Flight row = FlightDao.select(id);
        if (row != null) {
            CacheDao.put(row);
        }
        return row;
    }
}
