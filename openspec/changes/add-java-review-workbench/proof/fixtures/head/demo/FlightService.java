package demo;

final class FlightService {
    static Flight find(String id) {
        return CacheAside.load(id);
    }
}
