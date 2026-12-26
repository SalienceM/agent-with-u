package demo;

final class ExportApi {
    @GetMapping("/exports/{id}")
    static String csv(String id) {
        Flight row = FlightService.find(id);
        return row == null ? "" : row.id();
    }
}
